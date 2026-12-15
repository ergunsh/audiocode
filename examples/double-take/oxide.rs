// Oxide — a gently overloaded record head feeding a wandering tape path.
struct State {
    tape: [[f32; 1024]; 2],
    head: usize,
    dark: [f32; 2],
    wow: f32,
    flutter: f32,
}
const INITIAL: State = State {
    tape: [[0.; 1024]; 2], head: 0, dark: [0.; 2], wow: 0., flutter: 0.21,
};

// Two joined parabolas approximate a sine without libm.
fn wobble(phase: &mut f32, delta: f32) -> f32 {
    *phase += delta;
    if *phase >= 1.0 { *phase -= 1.0; }
    let x = *phase * 2.0 - 1.0;
    4.0 * x * (1.0 - x.abs())
}

fn process(input: [f32; 2], rate: f32, _frame: u64, p: Params, s: &mut State) -> [f32; 2] {
    let slow = wobble(&mut s.wow, 0.5 / rate);
    let fast = wobble(&mut s.flutter, 5.25 / rate);
    let age = p.wear;
    let drive = 1.0 + age * 6.0;
    let alpha = 1.0 / (1.0 + rate * (0.000010 + age * age * 0.00022));
    let mut out = [0.; 2];
    for ch in 0..2 {
        let v = (input[ch] * drive).clamp(-3., 3.);
        let soft = v * (27. + v * v) / (27. + 9. * v * v);
        let ink = input[ch] + age * (soft * (1.0 + 0.6 * age) / drive - input[ch]);
        s.dark[ch] += alpha * (ink - s.dark[ch]);
        s.tape[ch][s.head] = ink + age * (s.dark[ch] - ink);

        // Both channels drift together with a small azimuth difference.
        let skew = if ch == 0 { 0.00014 } else { 0.00010 };
        let delay = rate * (0.003 + p.drift * (0.0024 * slow + skew * fast));
        let whole = delay as usize;
        let tap = (s.head + 1024 - whole) & 1023;
        let a = s.tape[ch][tap];
        let b = s.tape[ch][(tap + 1023) & 1023];
        out[ch] = a + (b - a) * (delay - whole as f32);
    }
    s.head = (s.head + 1) & 1023;
    out
}
