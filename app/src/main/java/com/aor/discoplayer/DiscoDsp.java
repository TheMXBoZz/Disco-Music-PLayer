package com.aor.discoplayer;

import androidx.media3.common.C;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.audio.BaseAudioProcessor;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayDeque;

/**
 * Disco DSP chain for ExoPlayer, port of the desktop pedalboard chain:
 * preamp -> 10-band EQ (low shelf, 8 peaks, high shelf) -> compressor -> chorus -> delay
 * -> reverb (JUCE/Freeverb, same algorithm pedalboard uses) -> limiter.
 * It also produces the 48-band spectrum (no microphone permission needed).
 *
 * It sits before ExoPlayer's Sonic speed/pitch stage, so it works in "media time".
 */
public final class DiscoDsp extends BaseAudioProcessor {

    private static final DiscoDsp INSTANCE = new DiscoDsp();

    public static DiscoDsp get() {
        return INSTANCE;
    }

    // ---------------------------------------------------------------- params
    public static final double[] EQ_FREQS = {32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000};

    private static final class Params {
        boolean eqEnabled = true;
        float preampDb = 0f;
        float[] bands = new float[10];
        float roomSize = 0f, damping = 0.5f, wet = 0f, dry = 1f, width = 1f;
        float delaySeconds = 0f, delayFeedback = 0f, delayMix = 0f;
        float chorusMix = 0f;
        boolean compressor = false;
    }

    private volatile Params params = new Params();
    private volatile int paramsVersion = 1;
    private int appliedVersion = 0;

    public synchronized void setEq(boolean enabled, float preampDb, float[] bands) {
        Params p = copy(params);
        p.eqEnabled = enabled;
        p.preampDb = clamp(preampDb, -12f, 12f);
        for (int i = 0; i < 10; i++) p.bands[i] = i < bands.length ? clamp(bands[i], -12f, 12f) : 0f;
        params = p;
        paramsVersion++;
    }

    public synchronized void setRoom(float roomSize, float damping, float wet, float dry, float width,
                                     float delaySeconds, float delayFeedback, float delayMix,
                                     float chorusMix, boolean compressor) {
        Params p = copy(params);
        p.roomSize = clamp(roomSize, 0f, 1f);
        p.damping = clamp(damping, 0f, 1f);
        p.wet = clamp(wet, 0f, 1f);
        p.dry = clamp(dry, 0f, 1f);
        p.width = clamp(width, 0f, 1f);
        p.delaySeconds = clamp(delaySeconds, 0f, 2f);
        p.delayFeedback = clamp(delayFeedback, 0f, 0.85f);
        p.delayMix = clamp(delayMix, 0f, 1f);
        p.chorusMix = clamp(chorusMix, 0f, 1f);
        p.compressor = compressor;
        params = p;
        paramsVersion++;
    }

    private static Params copy(Params s) {
        Params p = new Params();
        p.eqEnabled = s.eqEnabled;
        p.preampDb = s.preampDb;
        p.bands = s.bands.clone();
        p.roomSize = s.roomSize;
        p.damping = s.damping;
        p.wet = s.wet;
        p.dry = s.dry;
        p.width = s.width;
        p.delaySeconds = s.delaySeconds;
        p.delayFeedback = s.delayFeedback;
        p.delayMix = s.delayMix;
        p.chorusMix = s.chorusMix;
        p.compressor = s.compressor;
        return p;
    }

    private static float clamp(float v, float lo, float hi) {
        return Math.max(lo, Math.min(hi, v));
    }

    // ---------------------------------------------------------------- state
    private int sampleRate = 44100;
    private int channels = 2;
    private int encoding = C.ENCODING_PCM_16BIT;

    private Biquad[][] eq; // [channel][band]
    private float preampGain = 1f;
    private boolean eqActive = false;

    private final Reverb reverb = new Reverb();
    private boolean reverbOn = false;

    private float[] delayL, delayR;
    private int delayPos, delayLen;
    private float delayFb, delayMix;
    private boolean delayOn = false;

    private float[] chorusL, chorusR;
    private int chorusPos;
    private double chorusPhase;
    private float chorusMix;
    private boolean chorusOn = false;

    private boolean compOn = false;
    private float compEnv = 0f;
    private float compAtt, compRel;

    private float limGain = 1f;
    // Loudness make-up for the room effects (reverb/delay/chorus/compressor used to make the
    // music quieter): measured before and after them, corrected slowly, limiter afterwards.
    private double mkPre = 0, mkPost = 0;
    private int mkCount = 0;
    private float makeup = 1f, makeupTarget = 1f, makeupCoef = 1e-4f;
    private float compGain = 1f;
    private int compCounter = 0;
    private volatile boolean spectrumEnabled = true;

    /** The UI is hidden (screen off): skip the FFT entirely. */
    public void setSpectrumEnabled(boolean enabled) {
        spectrumEnabled = enabled;
        if (!enabled) {
            synchronized (specQueue) {
                specQueue.clear();
            }
        }
    }
    private float limRel;

    // ---------------------------------------------------------------- spectrum
    public static final int FFT_SIZE = 4096;
    public static final int BANDS = 48;
    private static final int HOP = 1024;
    private final float[] specRing = new float[FFT_SIZE];
    private int specFill = 0;
    private int specHopCount = 0;
    private final float[] window = new float[FFT_SIZE];
    private final double[] fftRe = new double[FFT_SIZE];
    private final double[] fftIm = new double[FFT_SIZE];
    private int[] bandLo, bandHi;
    private double[] bandCenterBin, bandTilt;

    /** Spectrum frames waiting to be "heard": each covers HOP frames of media time. */
    private final ArrayDeque<float[]> specQueue = new ArrayDeque<>();
    private float[] lastShown = new float[BANDS];
    private double specCarryMs = 0;

    private DiscoDsp() {
        for (int i = 0; i < FFT_SIZE; i++) {
            window[i] = (float) (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FFT_SIZE - 1)));
        }
    }

    @Override
    protected AudioFormat onConfigure(AudioFormat inputAudioFormat) throws UnhandledAudioFormatException {
        if (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT && inputAudioFormat.encoding != C.ENCODING_PCM_FLOAT) {
            throw new UnhandledAudioFormatException(inputAudioFormat);
        }
        sampleRate = inputAudioFormat.sampleRate;
        channels = inputAudioFormat.channelCount;
        encoding = inputAudioFormat.encoding;
        setup();
        return inputAudioFormat;
    }

    private void setup() {
        eq = new Biquad[Math.max(1, channels)][10];
        for (int c = 0; c < eq.length; c++) for (int b = 0; b < 10; b++) eq[c][b] = new Biquad();
        reverb.setSampleRate(sampleRate);
        delayLen = Math.max(1, (int) (sampleRate * 2.1));
        delayL = new float[delayLen];
        delayR = new float[delayLen];
        delayPos = 0;
        int chorusLen = (int) (sampleRate * 0.05);
        chorusL = new float[chorusLen];
        chorusR = new float[chorusLen];
        chorusPos = 0;
        compAtt = (float) Math.exp(-1.0 / (0.010 * sampleRate));
        compRel = (float) Math.exp(-1.0 / (0.120 * sampleRate));
        limRel = (float) Math.exp(-1.0 / (0.060 * sampleRate));
        makeupCoef = (float) (1.0 - Math.exp(-1.0 / (0.25 * sampleRate)));
        buildSpectrumBins();
        appliedVersion = 0;
    }

    private void applyParamsIfChanged() {
        int v = paramsVersion;
        if (v == appliedVersion) return;
        appliedVersion = v;
        Params p = params;
        eqActive = p.eqEnabled;
        preampGain = p.eqEnabled ? (float) Math.pow(10, p.preampDb / 20.0) : 1f;
        for (int b = 0; b < 10; b++) {
            double gain = p.eqEnabled ? p.bands[b] : 0.0;
            for (Biquad[] chan : eq) {
                if (b == 0) chan[b].lowShelf(sampleRate, EQ_FREQS[b], 0.707, gain);
                else if (b == 9) chan[b].highShelf(sampleRate, Math.min(EQ_FREQS[b], sampleRate * 0.45), 0.707, gain);
                else chan[b].peak(sampleRate, EQ_FREQS[b], 1.41, gain);
            }
        }
        reverbOn = p.wet > 0.001f;
        reverb.setParameters(p.roomSize, p.damping, p.wet, p.dry, p.width);
        delayOn = p.delayMix > 0.001f && p.delaySeconds > 0.001f;
        delayFb = p.delayFeedback;
        delayMix = p.delayMix;
        int dlen = Math.max(1, Math.min(delayLen - 1, (int) (p.delaySeconds * sampleRate)));
        delayReadOffset = dlen;
        chorusOn = p.chorusMix > 0.001f;
        chorusMix = p.chorusMix;
        compOn = p.compressor;
    }

    private int delayReadOffset = 1;

    @Override
    public void queueInput(ByteBuffer input) {
        int remaining = input.remaining();
        if (remaining == 0) return;
        applyParamsIfChanged();
        ByteBuffer out = replaceOutputBuffer(remaining);
        input.order(ByteOrder.nativeOrder());
        boolean isFloat = encoding == C.ENCODING_PCM_FLOAT;
        int bytesPerSample = isFloat ? 4 : 2;
        int frames = remaining / (bytesPerSample * channels);
        float[] frame = new float[channels];
        for (int f = 0; f < frames; f++) {
            for (int c = 0; c < channels; c++) {
                frame[c] = isFloat ? input.getFloat() : input.getShort() / 32768f;
            }
            processFrame(frame);
            for (int c = 0; c < channels; c++) {
                float s = frame[c];
                if (isFloat) {
                    out.putFloat(s);
                } else {
                    int v = Math.round(s * 32767f);
                    if (v > 32767) v = 32767;
                    else if (v < -32768) v = -32768;
                    out.putShort((short) v);
                }
            }
        }
        // any trailing partial frame bytes are dropped (never happens with well-formed PCM)
        input.position(input.limit());
        out.flip();
    }

    private void processFrame(float[] x) {
        // preamp + EQ
        if (eqActive) {
            for (int c = 0; c < channels; c++) {
                float s = x[c] * preampGain;
                Biquad[] chain = eq[Math.min(c, eq.length - 1)];
                for (int b = 0; b < 10; b++) s = chain[b].process(s);
                x[c] = s;
            }
        }
        float l = x[0];
        float r = channels > 1 ? x[1] : x[0];
        final float preL = l, preR = r;
        final boolean roomOn = compOn || chorusOn || delayOn || reverbOn;

        if (compOn) {
            float level = Math.max(Math.abs(l), Math.abs(r));
            compEnv = level > compEnv ? compAtt * compEnv + (1 - compAtt) * level : compRel * compEnv + (1 - compRel) * level;
            // log/pow only every 16 samples (the envelope moves slowly), not 88 200 times a second
            if (++compCounter >= 16) {
                compCounter = 0;
                double over = 20 * Math.log10(compEnv + 1e-9) + 14.0;
                compGain = over > 0 ? (float) Math.pow(10, (-over * (1 - 1 / 2.2)) / 20.0) : 1f;
            }
            l *= compGain;
            r *= compGain;
        }
        if (chorusOn) {
            int n = chorusL.length;
            chorusL[chorusPos] = l;
            chorusR[chorusPos] = r;
            chorusPhase += 2 * Math.PI * 0.85 / sampleRate;
            if (chorusPhase > 2 * Math.PI) chorusPhase -= 2 * Math.PI;
            double centre = 0.007 * sampleRate;
            double depth = 0.22 * 0.005 * sampleRate;
            float dl = readFrac(chorusL, chorusPos, centre + depth * Math.sin(chorusPhase));
            float dr = readFrac(chorusR, chorusPos, centre + depth * Math.cos(chorusPhase));
            chorusPos = (chorusPos + 1) % n;
            l = l * (1 - chorusMix) + dl * chorusMix;
            r = r * (1 - chorusMix) + dr * chorusMix;
        }
        if (delayOn) {
            int rp = delayPos - delayReadOffset;
            if (rp < 0) rp += delayLen;
            float dl = delayL[rp], dr = delayR[rp];
            delayL[delayPos] = l + dl * delayFb;
            delayR[delayPos] = r + dr * delayFb;
            delayPos = (delayPos + 1) % delayLen;
            l = l * (1 - delayMix) + dl * delayMix;
            r = r * (1 - delayMix) + dr * delayMix;
        }
        if (reverbOn) {
            float[] o = reverb.process(l, r);
            l = o[0];
            r = o[1];
        }
        if (roomOn) {
            mkPre += preL * preL + preR * preR;
            mkPost += l * l + r * r;
            if (++mkCount >= 16384) { // ~0.37 s windows
                if (mkPre / mkCount > 1e-6 && mkPost > 1e-12) {
                    float t = (float) Math.max(0.5, Math.min(2.8, Math.sqrt(mkPre / mkPost)));
                    makeupTarget += (t - makeupTarget) * 0.35f;
                }
                mkPre = mkPost = 0;
                mkCount = 0;
            }
            makeup += (makeupTarget - makeup) * makeupCoef;
            l *= makeup;
            r *= makeup;
        } else if (makeup != 1f) {
            makeup = makeupTarget = 1f;
            mkPre = mkPost = 0;
            mkCount = 0;
        }

        // limiter at -0.6 dBFS
        float peak = Math.max(Math.abs(l), Math.abs(r));
        float ceiling = 0.933f;
        float target = peak > ceiling ? ceiling / peak : 1f;
        limGain = target < limGain ? target : limRel * limGain + (1 - limRel) * target;
        l *= limGain;
        r *= limGain;

        x[0] = l;
        if (channels > 1) x[1] = r;
        pushSpectrum(0.5f * (l + r));
    }

    private static float readFrac(float[] buf, int writePos, double delay) {
        int n = buf.length;
        double pos = writePos - delay;
        while (pos < 0) pos += n;
        int i0 = (int) pos;
        int i1 = (i0 + 1) % n;
        float fr = (float) (pos - i0);
        return buf[i0 % n] * (1 - fr) + buf[i1] * fr;
    }

    // ---------------------------------------------------------------- spectrum
    private void buildSpectrumBins() {
        double binHz = (double) sampleRate / FFT_SIZE;
        bandLo = new int[BANDS];
        bandHi = new int[BANDS];
        bandCenterBin = new double[BANDS];
        bandTilt = new double[BANDS];
        double lo = 30, hi = Math.min(16000, sampleRate * 0.45);
        for (int i = 0; i < BANDS; i++) {
            double e0 = lo * Math.pow(hi / lo, (double) i / BANDS);
            double e1 = lo * Math.pow(hi / lo, (double) (i + 1) / BANDS);
            double center = Math.sqrt(e0 * e1);
            bandCenterBin[i] = center / binHz;
            int b0 = (int) Math.ceil(e0 / binHz);
            int b1 = (int) Math.ceil(e1 / binHz);
            if (b1 - b0 >= 2) {
                bandLo[i] = b0;
                bandHi[i] = b1;
            } else {
                bandLo[i] = -1;
                bandHi[i] = -1;
            }
            bandTilt[i] = 3.0 * (Math.log(center / 1000.0) / Math.log(2));
        }
    }

    private void pushSpectrum(float mono) {
        if (!spectrumEnabled) return;
        specRing[specFill] = mono;
        specFill = (specFill + 1) % FFT_SIZE;
        if (++specHopCount < HOP) return;
        specHopCount = 0;
        for (int i = 0; i < FFT_SIZE; i++) {
            fftRe[i] = specRing[(specFill + i) % FFT_SIZE] * window[i];
            fftIm[i] = 0;
        }
        Fft.transform(fftRe, fftIm);
        int half = FFT_SIZE / 2;
        double norm = FFT_SIZE * 0.25;
        float[] bands = new float[BANDS];
        for (int b = 0; b < BANDS; b++) {
            double mag;
            if (bandLo[b] >= 0) {
                double acc = 0;
                int n = 0;
                for (int k = bandLo[b]; k < Math.min(bandHi[b], half); k++) {
                    acc += (fftRe[k] * fftRe[k] + fftIm[k] * fftIm[k]);
                    n++;
                }
                mag = n > 0 ? Math.sqrt(acc / n) / norm : 0;
            } else {
                double pos = bandCenterBin[b];
                int k0 = Math.max(0, Math.min(half - 2, (int) pos));
                double fr = pos - k0;
                double m0 = Math.hypot(fftRe[k0], fftIm[k0]);
                double m1 = Math.hypot(fftRe[k0 + 1], fftIm[k0 + 1]);
                mag = (m0 * (1 - fr) + m1 * fr) / norm;
            }
            double db = 20 * Math.log10(mag + 1e-7) + bandTilt[b];
            bands[b] = (float) Math.max(0, Math.min(1, (db + 62.0) / 56.0));
        }
        synchronized (specQueue) {
            specQueue.addLast(bands);
            while (specQueue.size() > 200) specQueue.pollFirst();
        }
    }

    /**
     * Returns the spectrum of what is being heard: frames are consumed at the rate the
     * playback position advances, so the bars stay in sync with the speakers even though
     * ExoPlayer processes audio ahead of time.
     */
    public float[] takeSpectrum(double elapsedMediaMs, boolean playing) {
        double frameMs = 1000.0 * HOP / sampleRate;
        synchronized (specQueue) {
            if (!playing) {
                for (int i = 0; i < BANDS; i++) lastShown[i] *= 0.8f;
                return lastShown.clone();
            }
            specCarryMs += Math.max(0, elapsedMediaMs);
            while (specCarryMs >= frameMs && !specQueue.isEmpty()) {
                lastShown = specQueue.pollFirst();
                specCarryMs -= frameMs;
            }
            if (specQueue.isEmpty()) specCarryMs = 0;
            return lastShown.clone();
        }
    }

    @Override
    protected void onFlush() {
        synchronized (specQueue) {
            specQueue.clear();
            specCarryMs = 0;
        }
        reverb.clear();
        if (delayL != null) {
            java.util.Arrays.fill(delayL, 0f);
            java.util.Arrays.fill(delayR, 0f);
        }
        if (eq != null) for (Biquad[] chan : eq) for (Biquad b : chan) b.reset();
        compEnv = 0f;
        limGain = 1f;
    }

    @Override
    protected void onReset() {
        onFlush();
    }

    // ================================================================ helpers
    /** RBJ cookbook biquad (transposed direct form II). */
    static final class Biquad {
        double b0 = 1, b1, b2, a1, a2;
        double z1, z2;

        void reset() {
            z1 = z2 = 0;
        }

        float process(float in) {
            double out = b0 * in + z1;
            z1 = b1 * in - a1 * out + z2;
            z2 = b2 * in - a2 * out;
            return (float) out;
        }

        void peak(double fs, double f0, double q, double gainDb) {
            if (Math.abs(gainDb) < 0.01) {
                identity();
                return;
            }
            double A = Math.pow(10, gainDb / 40), w = 2 * Math.PI * f0 / fs, alpha = Math.sin(w) / (2 * q), cos = Math.cos(w);
            double a0 = 1 + alpha / A;
            set((1 + alpha * A) / a0, (-2 * cos) / a0, (1 - alpha * A) / a0, (-2 * cos) / a0, (1 - alpha / A) / a0);
        }

        void lowShelf(double fs, double f0, double q, double gainDb) {
            if (Math.abs(gainDb) < 0.01) {
                identity();
                return;
            }
            double A = Math.pow(10, gainDb / 40), w = 2 * Math.PI * f0 / fs, cos = Math.cos(w), alpha = Math.sin(w) / (2 * q);
            double s = 2 * Math.sqrt(A) * alpha;
            double a0 = (A + 1) + (A - 1) * cos + s;
            set(A * ((A + 1) - (A - 1) * cos + s) / a0, 2 * A * ((A - 1) - (A + 1) * cos) / a0,
                    A * ((A + 1) - (A - 1) * cos - s) / a0, -2 * ((A - 1) + (A + 1) * cos) / a0,
                    ((A + 1) + (A - 1) * cos - s) / a0);
        }

        void highShelf(double fs, double f0, double q, double gainDb) {
            if (Math.abs(gainDb) < 0.01) {
                identity();
                return;
            }
            double A = Math.pow(10, gainDb / 40), w = 2 * Math.PI * f0 / fs, cos = Math.cos(w), alpha = Math.sin(w) / (2 * q);
            double s = 2 * Math.sqrt(A) * alpha;
            double a0 = (A + 1) - (A - 1) * cos + s;
            set(A * ((A + 1) + (A - 1) * cos + s) / a0, -2 * A * ((A - 1) + (A + 1) * cos) / a0,
                    A * ((A + 1) + (A - 1) * cos - s) / a0, 2 * ((A - 1) - (A + 1) * cos) / a0,
                    ((A + 1) - (A - 1) * cos - s) / a0);
        }

        private void identity() {
            set(1, 0, 0, 0, 0);
        }

        private void set(double nb0, double nb1, double nb2, double na1, double na2) {
            b0 = nb0;
            b1 = nb1;
            b2 = nb2;
            a1 = na1;
            a2 = na2;
        }
    }

    /** JUCE juce::Reverb (Freeverb), the same algorithm used by pedalboard.Reverb. */
    static final class Reverb {
        private static final int[] COMB = {1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617};
        private static final int[] ALLPASS = {556, 441, 341, 225};
        private static final int SPREAD = 23;
        private float[][][] comb = new float[2][8][];
        private int[][] combIdx = new int[2][8];
        private float[][] combLast = new float[2][8];
        private float[][][] ap = new float[2][4][];
        private int[][] apIdx = new int[2][4];
        private float gain = 0.015f, damp, feedback, wet1, wet2, dryGain;
        private final float[] out = new float[2];

        void setSampleRate(int sr) {
            double scale = sr / 44100.0;
            for (int c = 0; c < 2; c++) {
                for (int i = 0; i < 8; i++) comb[c][i] = new float[(int) ((COMB[i] + SPREAD * c) * scale) + 1];
                for (int i = 0; i < 4; i++) ap[c][i] = new float[(int) ((ALLPASS[i] + SPREAD * c) * scale) + 1];
            }
            clear();
        }

        void clear() {
            for (int c = 0; c < 2; c++) {
                for (int i = 0; i < 8; i++) {
                    if (comb[c][i] != null) java.util.Arrays.fill(comb[c][i], 0f);
                    combIdx[c][i] = 0;
                    combLast[c][i] = 0f;
                }
                for (int i = 0; i < 4; i++) {
                    if (ap[c][i] != null) java.util.Arrays.fill(ap[c][i], 0f);
                    apIdx[c][i] = 0;
                }
            }
        }

        void setParameters(float roomSize, float damping, float wetLevel, float dryLevel, float width) {
            // Same wet/dry balance as JUCE (wet*3 vs dry*2), normalised so dry=1 means unity
            // gain instead of +6 dB.
            float wet = wetLevel * 1.5f;
            dryGain = dryLevel;
            wet1 = 0.5f * wet * (1.0f + width);
            wet2 = 0.5f * wet * (1.0f - width);
            damp = damping * 0.4f;
            feedback = roomSize * 0.28f + 0.7f;
        }

        float[] process(float l, float r) {
            float input = (l + r) * gain;
            float outL = 0, outR = 0;
            for (int i = 0; i < 8; i++) {
                outL += combProcess(0, i, input);
                outR += combProcess(1, i, input);
            }
            for (int i = 0; i < 4; i++) {
                outL = apProcess(0, i, outL);
                outR = apProcess(1, i, outR);
            }
            out[0] = outL * wet1 + outR * wet2 + l * dryGain;
            out[1] = outR * wet1 + outL * wet2 + r * dryGain;
            return out;
        }

        private float combProcess(int c, int i, float input) {
            float[] buf = comb[c][i];
            int idx = combIdx[c][i];
            float output = buf[idx];
            combLast[c][i] = output * (1.0f - damp) + combLast[c][i] * damp;
            buf[idx] = input + combLast[c][i] * feedback;
            combIdx[c][i] = (idx + 1) % buf.length;
            return output;
        }

        private float apProcess(int c, int i, float input) {
            float[] buf = ap[c][i];
            int idx = apIdx[c][i];
            float bufferedValue = buf[idx];
            buf[idx] = input + bufferedValue * 0.5f;
            apIdx[c][i] = (idx + 1) % buf.length;
            return bufferedValue - input;
        }
    }
}
