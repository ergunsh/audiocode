// A pair of cross-fed resonators excited by the stereo input.
// The state belongs to this one occurrence in the song.
struct State {
    delay: [[f32; 2048]; 2],
    tone: [f32; 2],
    pos: usize,
}

const INITIAL: State = State {
    delay: [[0.0; 2048]; 2],
    tone: [0.0; 2],
    pos: 0,
};

fn process(input: [f32; 2], rate: f32, _frame: u64, p: Params, s: &mut State) -> [f32; 2] {
    let mut wet = [0.0; 2];
    for ch in 0..2 {
        let period = rate / (p.pitch * if ch == 0 { 1.0 } else { 1.503 });
        let whole = period as usize;
        let tap = (s.pos + 2048 - whole) % 2048;
        let a = s.delay[ch][tap];
        let b = s.delay[ch][(tap + 2047) % 2048];
        let sample = a + (b - a) * (period - whole as f32);
        s.tone[ch] += (sample - s.tone[ch]) * (0.18 + 0.8 * p.light);
        wet[ch] = s.tone[ch];
    }
    let mut out = [0.0; 2];
    for ch in 0..2 {
        let echo = wet[ch] * 0.92 + wet[1 - ch] * 0.08;
        let x = input[ch] + echo * p.ring;
        s.delay[ch][s.pos] = x / (1.0 + 0.12 * x.abs());
        out[ch] = input[ch] * (1.0 - p.mix) + wet[ch] * p.mix * 0.52;
    }
    s.pos = (s.pos + 1) % 2048;
    out
}
