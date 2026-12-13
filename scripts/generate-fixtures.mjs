#!/usr/bin/env node
// Generates the engine's IR test fixtures from real SDK programs.
//
// Fixtures used to be hand-maintained JSON whose structural hashes had to be
// recomputed by hand. That was error-prone -- during v0.2 they were patched by
// hand four times as the IR shape changed, and one edit silently did not apply
// -- and it invited a second implementation of the IR format just for tests.
//
// Generating them instead means a scenario is a few lines of ordinary SDK code,
// and the fixtures cannot drift from what the compiler actually emits. The
// engine still validates and rehashes them independently; that is where the
// TypeScript/Rust independence lives, not in fixtures being written by hand.
//
//   npm run fixtures          regenerate
//   npm run fixtures -- --check   fail if any fixture is stale (used by npm run check)

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const dist = resolve(import.meta.dirname, "../dist");
const A = await import(`${dist}/index.js`);
const { compileProjectIr } = await import(`${dist}/ir.js`);
const {
  arrange, audioClip, bank, bars, beats, bipolar, bpm, bus, compressor, convolve, dB, dbfs, dbtp, dc, delay, delayFx, distortion, env, eq, freeze, gain, hat, hz, impulse, instrument, kick808, limiter, master, mix, ms, noise, norm, notes,
  pitch, project, q, ratio, reverb, s, sample, saw, sec, section, send, seq, sine, standalone, subtractive, svf12,
} = A;

const routed = (arrangement) => project({
  arrangement,
  master: master({ input: bus({ id: "main", input: arrangement }) }),
});

// Independent authored references for internal audition bus controls.
const companionBusMix = (trimA = 0, trimReturn = 0, trimSource = 0, trimB = 0) => {
  const voice=instrument(v=>sine(v.note).mul(.2),{ampEnvelope:env.adsr({attack:ms(0),decay:ms(0),sustain:norm(1),release:ms(10)})}).voices(4).id('mix-voice');
  const a=notes(['A2'],{duration:beats(1)}).sound(voice).gain(dB(trimSource)).id('mix-a');
  const b=notes(['E3'],{duration:beats(1)}).sound(voice).id('mix-b');
  const song=arrange(section('mix-section',{length:beats(1),layers:[a,b]}));
  const dry=bus({id:'mix-dry',input:a,gain:env.curve([{at:ms(0),value:dB(-3+trimA)},{at:ms(250),value:dB(-9+trimA)}],{scope:'project'})});
  const ducked=bus({id:'mix-ducked',input:b,gain:dB(trimB)}).duck(dry,{amount:dB(-12),attack:ms(1),release:ms(30)});
  const post=send({id:'mix-post',source:dry,level:dB(-9),gain:dB(trimReturn),chain:[distortion({kind:'soft',drive:norm(.6),mix:norm(1)})]});
  const pre=send({id:'mix-pre',source:dry,preFader:true,level:dB(-12),chain:[eq([{type:'highpass',frequency:hz(40)}])]});
  return project({arrangement:song,master:master({input:bus({id:'mix-main',input:[dry,ducked,post,pre]})})});
};

const companionSolo = (selection = 'all') => {
  const voice=instrument(v=>sine(v.note).mul(.12),{ampEnvelope:env.adsr({attack:ms(0),decay:ms(0),sustain:norm(1),release:ms(10)})}).voices(4).id('solo-voice');
  const a=notes(['A2'],{duration:beats(1)}).sound(voice).id('solo-a');
  const b=notes(['E3'],{duration:beats(1)}).sound(voice).id('solo-b');
  const song=arrange(section('solo-section',{length:beats(1),layers:[a,b]}));
  const dry=bus({id:'solo-dry',input:a,gain:dB(selection==='mute-a'?-144:0)});
  const ducked=bus({id:'solo-ducked',input:b}).duck(dry,{amount:dB(-12),attack:ms(1),release:ms(30)});
  const sendA=send({id:'solo-send-a',source:dry,level:dB(selection==='b'?-144:0),chain:[]});
  const sendB=send({id:'solo-send-b',source:ducked,level:dB(['a','mute-a'].includes(selection)?-144:0),chain:[]});
  const wet=bus({id:'solo-return',input:[sendA,sendB],gain:dB(-9),chain:[distortion({kind:'soft',drive:norm(.6),mix:norm(1)})]});
  const directA=bus({id:'solo-a-bypass',input:dry,gain:dB(['b','return'].includes(selection)?-144:0)});
  const directB=bus({id:'solo-b-bypass',input:ducked,gain:dB(['a','return','a-return','mute-a'].includes(selection)?-144:0)});
  return project({arrangement:song,master:master({input:bus({id:'solo-main',input:[directA,directB,wet]})})});
};

const companionSource = (kind, trim=0, solo=false, rootTrim=0) => {
  if(kind==='graph') return standalone(sine(hz(220)).gain(dB(-12+trim)).id('source-graph'),{duration:ms(300)});
  const voice=instrument(v=>sine(v.note).mul(.15),{ampEnvelope:env.adsr({attack:ms(0),decay:ms(0),sustain:norm(1),release:ms(10)})}).voices(4).id('source-voice');
  const a=notes(['A2'],{duration:beats(1)}).sound(voice).gain(dB(trim)).id('source-a');
  const b=notes(['E3'],{duration:beats(1)}).sound(voice).gain(dB(solo?-144:0)).id('source-b');
  if(kind==='playable') return standalone([a,b]);
  const frozen=sine(hz(330)).gain(dB(-15)).freeze({duration:ms(300)});
  const clip=audioClip(frozen,{duration:beats(.5),gain:dB(trim)}).id('source-clip');
  const song=arrange(section('source-section',{length:beats(1),layers:kind==='clip'?[b,clip]:[a,b]}));
  if(kind==='arrangement-nonlinear') return project({arrangement:song,master:master({input:bus({id:'source-main',input:song,chain:[distortion({kind:'soft',drive:norm(.6),mix:norm(1)})]})})});
  return project({arrangement:song,master:master({input:bus({id:'main',input:song,gain:dB(rootTrim)})})});
};

const companionSourceDetector = (reference=false) => {
  const voice=instrument(v=>sine(v.note).mul(.15),{ampEnvelope:env.adsr({attack:ms(0),decay:ms(0),sustain:norm(1),release:ms(10)})}).voices(4).id('detector-voice');
  const a=notes(['A2'],{duration:beats(1)}).sound(voice).id('detector-a');
  const b=s(kick808({decay:ms(100)})).pattern('x').id('detector-b');
  const song=arrange(section('detector-section',{length:beats(1),layers:[a,b]}));
  const input=reference?[bus({id:'detector-a-route',input:a}),bus({id:'detector-b-route',input:b,gain:dB(-144)})]:song;
  return project({arrangement:song,master:master({input:bus({id:'detector-main',input}).duck(b,{amount:dB(-12),attack:ms(1),release:ms(30)})})});
};

// Each scenario is the program a fixture represents. Keep them minimal: a
// fixture exists to give the engine something specific to validate or render.
const scenarios = {
  "companion-bus-mix": () => companionBusMix(),
  "companion-bus-mix-trim": () => companionBusMix(-6),
  "companion-bus-mix-mute": () => companionBusMix(-144),
  "companion-bus-mix-return": () => companionBusMix(0,-6),
  "companion-solo-all": () => companionSolo("all"),
  "companion-solo-a": () => companionSolo("a"),
  "companion-solo-b": () => companionSolo("b"),
  "companion-solo-return": () => companionSolo("return"),
  "companion-solo-a-return": () => companionSolo("a-return"),
  "companion-solo-mute-a": () => companionSolo("mute-a"),
  "companion-source-routed-trim": () => companionBusMix(0,0,-6),
  "companion-source-routed-mute": () => companionBusMix(0,0,-144),
  "companion-source-graph": () => companionSource("graph",0),
  "companion-source-graph-trim": () => companionSource("graph",-6),
  "companion-source-graph-mute": () => companionSource("graph",-144),
  "companion-source-playable": () => companionSource("playable",0),
  "companion-source-playable-trim": () => companionSource("playable",-6),
  "companion-source-playable-mute": () => companionSource("playable",-144),
  "companion-source-arrangement": () => companionSource("arrangement",0),
  "companion-source-arrangement-trim": () => companionSource("arrangement",-6),
  "companion-source-arrangement-mute": () => companionSource("arrangement",-144),
  "companion-source-clip": () => companionSource("clip",0),
  "companion-source-clip-trim": () => companionSource("clip",-6),
  "companion-source-clip-mute": () => companionSource("clip",-144),
  "companion-source-detector": () => companionSourceDetector(),
  "companion-source-detector-solo": () => companionSourceDetector(true),
  "companion-source-arrangement-nonlinear": () => companionSource('arrangement-nonlinear'),
  "companion-source-playable-solo": () => companionSource("playable",0,true),
  "companion-source-arrangement-solo": () => companionSource("arrangement",0,true),
  "companion-source-arrangement-nonlinear-solo": () => companionSource("arrangement-nonlinear",0,true),
  "companion-source-clip-solo": () => companionSource("clip",0,true),
  "companion-mix-revision-before": () => companionBusMix(-6,0,-3,-144),
  "companion-mix-revision-after": () => companionBusMix(-6,-6,-3,-144),
  "companion-source-arrangement-root-trim": () => companionSource('arrangement',0,false,-6),
  "companion-source-graph-double-trim": () => companionSource('graph',-12),
  "section-transition-state-project": () => {
    const source=sine(hz(220)).gain(dB(-20));
    const voice=instrument(v=>A.saturate(sine(v.note).gain(dB(-20)),norm(.4)),{ampEnvelope:env.adsr({attack:ms(20),decay:ms(30),sustain:norm(.7),release:ms(250)})});
    const part=A.note("A3",{duration:beats(8)}).sound(voice);
    const clip=audioClip(source.freeze({duration:ms(2000)}),{duration:beats(4)}).id("state-clip");
    return routed(arrange(
      section("fade",{length:beats(4),layers:[part,clip],transitionOut:A.transition.fade({duration:beats(2)})}),
      section("cut",{length:beats(4),layers:[part],transitionOut:A.transition.cut()})
    ));
  },
  "section-transitions-project": () => routed(arrange(
    section("intro", {length:beats(4), layers:[A.note("A3",{duration:beats(8)}).sound(instrument(v=>sine(v.note).gain(dB(-20))))], transitionOut:A.transition.overlap({duration:bars(.25)})}),
    section("main", {length:beats(4), layers:[A.note("C4",{duration:beats(8)}).sound(instrument(v=>sine(v.note).gain(dB(-20))))], transitionOut:A.transition.fade({duration:beats(2)})})
  )),
  "voice-expression-project": () => standalone(A.NotePattern.from(seq(
    A.note("A3", {duration:beats(1.5)}), A.note("A5", {duration:beats(1.5)}),
    A.note("A2", {duration:beats(1.5)}), A.note("A4", {duration:beats(1.5)})
  )).sound(subtractive({oscillators:[{wave:"sine",level:dB(-18)}],glide:ms(350),
    ampEnvelope:env.adsr({attack:ms(80),decay:ms(30),sustain:norm(.6),release:ms(120),curve:"exponential"})}).voices(1))),
  "companion-grid-odd-meter": () => {
    const part=s(kick808()).pattern("x").id("grid-pulse");
    const song=arrange(section("seven-eighths",{length:bars(4),layers:[part]}));
    return project({arrangement:song,tempo:bpm(97),meter:[7,8],master:master({input:bus({id:"grid-main",input:song})})});
  },
  "musical-clock-project": () => {
    const modulation=A.control.map(A.lfo.saw(bars(1)),{input:[bipolar(-1),bipolar(1)],output:[norm(.1),norm(.8)]});
    const source=instrument(({note})=>sine(note).mul(modulation)).freeze({note:hz(440),duration:ms(200)});
    const part=s(A.player(source,{rootNote:hz(440)})).pattern("x x");
    const song=arrange(section("clock-section",{length:bars(3),layers:[part]}));
    return project({arrangement:song,
      tempoMap:A.tempoMap([{at:beats(0),bpm:bpm(120)},{at:beats(4),bpm:bpm(180)}]),
      meterMap:A.meterMap([{at:beats(0),numerator:4,denominator:4},{at:beats(8),numerator:3,denominator:4}]),
      master:master({input:bus({id:"main",input:song,gain:seq(dB(-6),dB(-3)).cycle(bars(2)).toControl({interpolation:"linear"}),chain:[
        delayFx({time:beats(.5),feedback:norm(.2),mix:modulation,maxTail:ms(150)}).id("clock-delay"),
      ]})})});
  },
  "arrangement-effect-controls": () => {
    const movement = env.curve([{at:ms(0),value:norm(0)},{at:ms(83),value:norm(.7)}],{scope:"project"});
    const pulse = seq(norm(0),norm(.3)).toControl({interpolation:"step"});
    const part = s(kick808()).pattern("x ~ x ~");
    const song = arrange(section("controlled-section",{length:beats(2),layers:[part]}));
    return project({arrangement:song,master:master({input:bus({id:"controlled-main",input:song,chain:[
      eq([{type:"peak",frequency:A.control.map(movement,{input:[norm(0),norm(1)],output:[hz(200),hz(3000)]}),
        gain:A.control.map(movement,{input:[norm(0),norm(1)],output:[dB(-3),dB(3)]}),q:A.control.constant(q(.7))}]).id("controlled-eq"),
      compressor({threshold:env.curve([{at:ms(0),value:dbfs(-20)},{at:ms(83),value:dbfs(-10)}],{scope:"project"}),
        makeup:A.control.constant(dB(1)),ratio:ratio(3),attack:ms(2),release:ms(50),lookahead:ms(4)}).id("controlled-compressor"),
      delayFx({time:ms(20),feedback:norm(.2),mix:pulse,maxTail:ms(100)}).id("controlled-delay"),
      reverb({size:norm(.2),decay:ms(100),damping:norm(.3),mix:movement,maxTail:ms(200)}).id("controlled-reverb"),
      distortion({kind:"soft",drive:movement,mix:pulse}).id("controlled-distortion"),
    ]})})});
  },
  "sample-player-bank": () => standalone(s(A.player(bank({
    original: sample("clips/source"), reversed: sample("clips/source").reverse(),
  })).voices(2).id("sample-bank")).pattern("x:original x:reversed").id("sample-part")),
  "sample-player-pitched": () => standalone(A.note("A3", {duration: beats(2)})
    .sound(A.player(sample("clips/source"), {rootNote: pitch("A4"), mode: "gated"}))),
  "sample-player-nested": () => {
    const first = A.player(sample("clips/source")).freeze({duration: ms(100)});
    const second = A.player(first, {rootNote: hz(440)}).freeze({duration: ms(200), note: hz(220)});
    return standalone(s(A.player(second)).pattern("x"));
  },
  "sample-player-frozen-root": () => standalone(A.player(
    A.player(sample("clips/source")).freeze({duration: ms(100)}),
    {rootNote: hz(440)},
  ).freeze({duration: ms(200), note: hz(220)})),
  "sample-player-seeded": () => standalone(s(A.player(noise().freeze({duration: ms(100), seed: "inherit"}))).pattern("x x")),
  "sample-player-mixed-bank": () => standalone(s(bank({
    kick: kick808(), sample: sample("clips/source"), frozen: sine(hz(220)).freeze({duration: ms(100)}),
  })).pattern("x:kick x:sample x:frozen")),
  "sample-player-arrangement": () => {
    const frozen = A.player(sample("clips/source")).freeze({duration: ms(100)});
    const part = s(A.player(frozen)).pattern("x x");
    return routed(arrange(section("sample-section", {length: beats(2), layers: [part]}).repeat(2)));
  },

  // v0.1 signal programs.
  "tone-project": () => standalone(sine(hz(440)).gain(dB(-6)).id("tone"), { duration: sec(0.5) }),
  "silent-project": () => standalone(dc(0).id("silence"), { duration: sec(0.1) }),
  "delay-project": () =>
    standalone(delay(gain(sine(hz(330)), dB(-12)), { time: ms(13), feedback: norm(0.35), damping: norm(0) }).id("out"), { duration: sec(0.3) }),
  "checkpoint-delay-project": () =>
    standalone(delay(dc(0.1), { time: ms(13), feedback: norm(0.35), damping: norm(0.2) }).id("checkpoint-out"), { duration: sec(3) }),
  "checkpoint-generated-project": () => standalone(delay(svf12(mix(
    sine(hz(217)).gain(dB(-12)),
    noise("pink").randomStream("checkpoint-noise").gain(dB(-24)),
    impulse().gain(dB(-18)),
  ), { mode: "lowpass", cutoff: hz(1800), q: q(0.8) }), {
    time: ms(13), feedback: norm(0.35), damping: norm(0.2),
  }).id("checkpoint-generated-out"), { duration: sec(3) }),
  "convolve-project": () =>
    standalone(convolve(sine(hz(220)), sample("irs/short"), { mix: norm(0.6) }).id("convolved"), { duration: sec(0.05) }),
  "materialization-project": () => standalone(freeze(
    delay(sine(hz(330)).gain(dB(-12)), {
      time: ms(13), feedback: norm(0.35), damping: norm(0),
    }),
    { duration: ms(80), tail: ms(40), seed: "inherit" },
  ).id("frozen-tone")),
  "instrument-materialization-project": () => standalone(freeze(
    subtractive({
      oscillators: [{ wave: "sine" }],
      ampEnvelope: env.adsr({ attack: ms(0), decay: ms(0), sustain: norm(1), release: ms(40) }),
    }).id("frozen-instrument"),
    { note: hz(220), velocity: norm(0.65), duration: ms(80), tail: ms(40), seed: "inherit" },
  ).id("frozen-note")),
  "instrument-materialization-parameter-project": () => {
    const voice = instrument((context) => sine(context.note)
      .mul(context.param("level")), {
      ampEnvelope: env.adsr({ attack: ms(0), decay: ms(0), sustain: norm(1), release: ms(40) }),
      parameters: [{ name: "level", default: norm(0.5), min: norm(0), max: norm(1) }],
    }).id("bound-instrument");
    return standalone(voice.freeze(
      { level: norm(0.25) },
      { note: hz(220), duration: ms(80), tail: ms(40), seed: "inherit" },
    ).id("bound-note"));
  },

  // A three-note chord on one sustained instrument: the base playable case.
  "playable-chord": () =>
    standalone(notes(["C4", "E4", "G4"], { duration: beats(1) })
      .sound(instrument((context) => sine(context.note)).voices(3).id("synth"))
      .id("chord")),

  // Independent layers with simultaneous polyphony, noise and a later choke.
  "playable-parallel-sources": () => standalone([
    notes(["C3", "E3", "G3", "B3"], {duration: beats(2)})
      .sound(instrument(v => saw(v.note).add(noise("pink").mul(.02)).mul(v.velocity), {
        ampEnvelope: env.adsr({attack: ms(1), decay: ms(30), sustain: norm(.6), release: ms(70)}),
      }).voices(8).chokeGroup("parallel").id("parallel-pad")).gain(dB(-18)).id("parallel-a"),
    notes(["D4", "F4", "A4"], {duration: beats(1)})
      .sound(instrument(v => sine(v.note)).voices(8).id("parallel-bell")).gain(dB(-24)).id("parallel-b"),
    s(kick808({decay: ms(60)}).chokeGroup("parallel").id("parallel-kick"))
      .pattern("~ x ~ ~").id("parallel-hit"),
  ]),

  // Seeded hat: independent filtered air/stick noise changes with the root seed.
  "playable-hat": () =>
    standalone(notes(["A5"], { duration: beats(1) })
      .sound(hat({ decay: ms(70) }).id("hat"))
      .id("hat")),

  // Layer parts reused below, so a combined fixture and the single-layer
  // fixtures it is compared against are built from the same definitions.
  ...(() => {
    const pad = (group) => {
      const voice = subtractive({ oscillators: [{ wave: "saw" }] }).id("pad");
      return notes(["C3"], { duration: beats(2) })
        .sound(group ? voice.chokeGroup(group) : voice)
        .id("a-pad");
    };
    const hit = (group) => {
      const voice = kick808({ decay: ms(60) }).id("hit");
      return s(group ? voice.chokeGroup(group) : voice).pattern("~ x ~ ~").id("b-hit");
    };
    return {
      // Two independent layers, and each alone, so a test can prove the
      // combined render is more than either part.
      "playable-layers": () => standalone([pad(), hit()]),
      "playable-layer-pad": () => standalone([pad()]),
      "playable-layer-hit": () => standalone([hit()]),
      // The same two layers sharing a choke group. The hit lands on beat one,
      // while the pad is still sounding, so the choke is audible.
      "playable-choke": () => standalone([pad("hats"), hit("hats")]),
      // A layer whose second note starts exactly where its first ends, so one
      // frame carries a NoteOff and a NoteOn in the same layer, against a
      // sustained layer that a missed choke would leave sounding.
      "playable-same-frame": () => standalone([
        s(subtractive({ oscillators: [{ wave: "saw" }] }).chokeGroup("hats").id("stab"))
          .pattern("x x ~ ~").id("a-stab"),
        notes(["C3"], { duration: beats(4) })
          .sound(subtractive({ oscillators: [{ wave: "saw" }] }).chokeGroup("hats").id("bed"))
          .id("b-bed"),
      ]),
    };
  })(),

  // An amplitude envelope with a release, so the render carries a tail.
  "playable-enveloped": () =>
    standalone(notes(["C3"], { duration: beats(1) })
      .sound(subtractive({
        oscillators: [{ wave: "saw" }],
        ampEnvelope: env.adsr({ attack: ms(40), decay: ms(0), sustain: norm(1), release: ms(300) }),
      }).id("shaped"))
      .id("shaped")),

  // Two identical notes whose only difference is a per-event parameter
  // binding, so a render proves the binding is what is audible.
  "playable-parameter": () => {
    const lead = instrument((context) => svf12(saw(context.note), { mode: "lowpass", cutoff: context.param("cutoff"), q: q(4) }), {
      parameters: [{ name: "cutoff", default: hz(500), min: hz(80), max: hz(12000) }],
    }).voices(2).id("lead");
    return standalone([notes(["A3"], { duration: beats(1) })
      .sound(lead)
      .fast(2)
      .set("cutoff", seq(hz(300), hz(5000)))
      .id("lead")]);
  },

  // Two kick hits whose only difference is a rebound archetype parameter, so a
  // render proves an archetype's own surface reaches the engine.
  "playable-archetype": () =>
    standalone([s(kick808({ decay: ms(200) }).voices(2).id("drum"))
      .pattern("x ~ x ~")
      .set("tune", seq(hz(40), hz(160)))
      .id("drum-part")]),

  // The same archetype switches named presets per event. The variant name is
  // carried in IR and resolved independently by the native engine.
  "playable-variant": () =>
    standalone([s(kick808().voices(2).id("variant-kick"))
      .pattern("x:tight-club ~ x:long-boom ~")
      .id("variant-part")]),

  // One notation layer routes hits to two different instrument-bank entries;
  // SDK lowering emits one canonical native layer per selected entry.
  "playable-bank": () =>
    standalone([s(bank({
      hat: hat({ decay: ms(45) }).id("bank-hat"),
      kick: kick808({ decay: ms(120) }).id("bank-kick"),
    })).pattern("x:kick x:hat x:kick x:hat").id("bank-part")]),

  // One note sustained across the whole project, for partial-range replay.
  "playable-sustained": () =>
    standalone(notes(["A3"], { duration: beats(4) })
      .sound(subtractive({
        oscillators: [{ wave: "saw" }],
        ampEnvelope: env.adsr({ attack: ms(1), decay: ms(500), sustain: norm(0.6), release: ms(10) }),
      }).id("pad"))
      .id("pad")),

  // One reusable local pattern placed through two deterministic section
  // instances. The engine expands the cycle against each half-open section.
  "arrangement-sections": () => {
    const drums = s(kick808({ decay: ms(80) }).id("arrangement-kick"))
      .pattern("x ~ x ~")
      .id("arrangement-drums");
    const verse = section("verse", { length: bars(2), layers: [drums] });
    return routed(arrange(verse.repeat(2)).id("song"));
  },

  // Ordered static EQ on a submix and the master. This exercises the authored
  // Effect table and both processor-chain ownership points.
  "arrangement-eq": () => {
    const drums = s(kick808({ decay: ms(80) }).id("eq-kick"))
      .pattern("x ~ x ~")
      .id("eq-drums");
    const song = arrange(section("eq-section", { length: bars(1), layers: [drums] })).id("eq-song");
    const cleanup = eq([{ type: "highpass", frequency: hz(30) }]).id("cleanup");
    const tone = eq([{ type: "low-shelf", frequency: hz(180), gain: dB(3) }]).id("tone");
    return project({
      arrangement: song,
      master: master({
        input: bus({ id: "eq-main", input: song, chain: [cleanup, tone] }),
        chain: [tone, cleanup],
      }),
    });
  },

  // Stateful lookahead compression interleaved with EQ. This fixture
  // drives native validation for every compressor field and chain ordering.
  "arrangement-compressor": () => {
    const drums = s(kick808({ decay: ms(80) }).id("compressor-kick"))
      .pattern("x ~ x ~")
      .id("compressor-drums");
    const song = arrange(section("compressor-section", { length: bars(1), layers: [drums] })).id("compressor-song");
    const cleanup = eq([{ type: "highpass", frequency: hz(25) }]).id("compressor-cleanup");
    const dynamics = compressor({
      threshold: dbfs(-18),
      ratio: ratio(4),
      attack: ms(12),
      release: ms(90),
      knee: dB(6),
      makeup: dB(2),
      detector: "peak",
      lookahead: ms(10),
    }).id("drum-compressor");
    return project({
      arrangement: song,
      master: master({
        input: bus({ id: "compressor-main", input: song, chain: [cleanup, dynamics] }),
        chain: [dynamics, cleanup],
      }),
    });
  },

  // One explicit true-peak limiter on a bus and the master. Its fixed
  // interpolator horizon plus authored lookahead exercises latency planning.
  "arrangement-limiter": () => {
    const tone = notes(["A4"], { duration: beats(2) })
      .sound(instrument((voice) => sine(voice.note).mul(voice.gate)).id("limiter-voice"))
      .id("limiter-tone");
    const song = arrange(section("limiter-section", { length: beats(2), layers: [tone] })).id("limiter-song");
    const ceiling = limiter({ ceiling: dbtp(-3), release: ms(80), lookahead: ms(2) }).id("true-peak-limiter");
    return project({
      arrangement: song,
      master: master({
        input: bus({ id: "limiter-main", input: song, chain: [ceiling] }),
        chain: [ceiling],
      }),
    });
  },

  // Beat-timed ping-pong feedback with an explicit hard tail cap. This exact
  // record drives native delay-effect validation independently of the SDK.
  "arrangement-delay-effect": () => {
    const tone = notes(["A4"], { duration: beats(1) })
      .sound(instrument((voice) => sine(voice.note).mul(voice.gate)).id("delay-effect-voice"))
      .id("delay-effect-tone");
    const song = arrange(section("delay-effect-section", { length: beats(1), layers: [tone] }))
      .id("delay-effect-song");
    const echo = delayFx({
      time: beats(0.25),
      feedback: norm(0.5),
      damping: norm(0.35),
      stereo: "ping-pong",
      mix: norm(0.4),
      maxTail: ms(800),
    }).id("ping-pong-delay");
    return project({
      arrangement: song,
      master: master({ input: bus({ id: "delay-effect-main", input: song, chain: [echo] }) }),
    });
  },

  // A single authored master delay on an otherwise stateless root route. Its
  // four-second source publishes one-second effect-state checkpoints.
  "checkpoint-arrangement-delay-project": () => {
    const voice = instrument((context) => sine(context.note).mul(context.gate))
      .randomStream("checkpoint-arrangement-voice")
      .id("checkpoint-arrangement-instrument");
    const tone = notes(["A3", "C4", "E4", "A4"], { duration: beats(1) })
      .sound(voice)
      .id("checkpoint-arrangement-tone");
    const song = arrange(section("checkpoint-arrangement-section", {
      length: bars(2),
      layers: [tone],
    })).id("checkpoint-arrangement-song");
    const echo = delayFx({
      time: ms(37),
      feedback: norm(0.55),
      damping: norm(0.3),
      stereo: "ping-pong",
      mix: norm(0.4),
      maxTail: ms(600),
    }).id("checkpoint-arrangement-delay");
    return project({
      arrangement: song,
      master: master({
        input: bus({ id: "checkpoint-arrangement-main", input: song }),
        chain: [echo],
      }).id("checkpoint-arrangement-master"),
    });
  },

  // One ordered five-band master EQ on the checkpointable direct route.
  "checkpoint-arrangement-eq-project": () => {
    const voice = instrument((context) => sine(context.note).mul(context.gate))
      .id("checkpoint-eq-instrument");
    const tone = s(voice).pattern("x ~ x x").id("checkpoint-eq-tone");
    const song = arrange(section("checkpoint-eq-section", {
      length: bars(2), layers: [tone],
    })).id("checkpoint-eq-song");
    const toneShape = eq([
      { type: "highpass", frequency: hz(45), q: q(0.72) },
      { type: "low-shelf", frequency: hz(180), gain: dB(2) },
      { type: "peak", frequency: hz(1_200), gain: dB(-3), q: q(1.4) },
      { type: "high-shelf", frequency: hz(5_000), gain: dB(1.5) },
      { type: "lowpass", frequency: hz(14_000), q: q(0.8) },
    ]).id("checkpoint-master-eq");
    return project({
      arrangement: song,
      master: master({
        input: bus({ id: "checkpoint-eq-main", input: song }),
        chain: [toneShape],
      }).id("checkpoint-eq-master"),
    });
  },

  // One authored master room on the direct checkpointable route. Its explicit
  // predelay exercises every nested delay-line family and its bounded tail
  // keeps the fixture fast while still crossing three checkpoint frames.
  "checkpoint-arrangement-reverb-project": () => {
    const voice = instrument((context) => sine(context.note).mul(context.gate))
      .randomStream("checkpoint-reverb-voice")
      .id("checkpoint-reverb-instrument");
    const tone = s(voice).pattern("x ~ x x").id("checkpoint-reverb-tone");
    const song = arrange(section("checkpoint-reverb-section", {
      length: bars(2), layers: [tone],
    })).id("checkpoint-reverb-song");
    const room = reverb({
      size: norm(0.62),
      decay: ms(850),
      damping: norm(0.37),
      predelay: ms(13),
      mix: norm(0.46),
      maxTail: ms(900),
    }).id("checkpoint-master-reverb");
    return project({
      arrangement: song,
      master: master({
        input: bus({ id: "checkpoint-reverb-main", input: song }),
        chain: [room],
      }).id("checkpoint-reverb-master"),
    });
  },

  // Three supported authored stages share one ordered checkpoint envelope on
  // the direct arrangement master route.
  "checkpoint-arrangement-effect-chain-project": () => {
    const voice = instrument((context) => sine(context.note).mul(context.gate))
      .id("checkpoint-chain-instrument");
    const tone = s(voice).pattern("x ~ x x").id("checkpoint-chain-tone");
    const song = arrange(section("checkpoint-chain-section", {
      length: bars(2), layers: [tone],
    })).id("checkpoint-chain-song");
    const echo = delayFx({
      time: ms(31), feedback: norm(0.42), damping: norm(0.24),
      stereo: "ping-pong", mix: norm(0.35), maxTail: ms(350),
    }).id("checkpoint-chain-delay");
    const toneShape = eq([
      { type: "highpass", frequency: hz(50), q: q(0.75) },
      { type: "peak", frequency: hz(1_400), gain: dB(-2), q: q(1.2) },
    ]).id("checkpoint-chain-eq");
    const room = reverb({
      size: norm(0.55), decay: ms(600), damping: norm(0.4), predelay: ms(11),
      mix: norm(0.3), maxTail: ms(450),
    }).id("checkpoint-chain-reverb");
    return project({
      arrangement: song,
      master: master({
        input: bus({ id: "checkpoint-chain-main", input: song }),
        chain: [echo, toneShape, room],
      }).id("checkpoint-chain-master"),
    });
  },

  // The same supported chain one routing boundary earlier, before a non-unity
  // root-bus fader and with an empty master chain.
  "checkpoint-arrangement-bus-effects-project": () => {
    const voice = instrument((context) => sine(context.note).mul(context.gate))
      .id("checkpoint-bus-effects-instrument");
    const tone = s(voice).pattern("x ~ x x").id("checkpoint-bus-effects-tone");
    const song = arrange(section("checkpoint-bus-effects-section", {
      length: bars(2), layers: [tone],
    })).id("checkpoint-bus-effects-song");
    const echo = delayFx({
      time: ms(29), feedback: norm(0.4), damping: norm(0.2),
      stereo: "ping-pong", mix: norm(0.32), maxTail: ms(300),
    }).id("checkpoint-bus-effects-delay");
    const toneShape = eq([
      { type: "highpass", frequency: hz(55), q: q(0.78) },
      { type: "peak", frequency: hz(1_600), gain: dB(-1.5), q: q(1.1) },
    ]).id("checkpoint-bus-effects-eq");
    const room = reverb({
      size: norm(0.5), decay: ms(550), damping: norm(0.42), predelay: ms(9),
      mix: norm(0.28), maxTail: ms(400),
    }).id("checkpoint-bus-effects-reverb");
    return project({
      arrangement: song,
      master: master({
        input: bus({
          id: "checkpoint-bus-effects-main", input: song, gain: dB(-2),
          pan: bipolar(0.2), chain: [echo, toneShape, room],
        }),
      }).id("checkpoint-bus-effects-master"),
    });
  },

  // Two serial bus boundaries with checkpointable state on both sides of the
  // child fader/pan, and an effect-free master.
  "checkpoint-arrangement-nested-bus-effects-project": () => {
    const voice = instrument((context) => sine(context.note).mul(context.gate))
      .id("checkpoint-nested-bus-instrument");
    const tone = s(voice).pattern("x ~ x x").id("checkpoint-nested-bus-tone");
    const song = arrange(section("checkpoint-nested-bus-section", {
      length: bars(2), layers: [tone],
    })).id("checkpoint-nested-bus-song");
    const echo = delayFx({
      time: ms(31), feedback: norm(0.42), damping: norm(0.24),
      stereo: "ping-pong", mix: norm(0.35), maxTail: ms(250),
    }).id("checkpoint-nested-bus-delay");
    const room = reverb({
      size: norm(0.52), decay: ms(600), damping: norm(0.4), predelay: ms(11),
      mix: norm(0.3), maxTail: ms(300),
    }).id("checkpoint-nested-bus-reverb");
    const child = bus({
      id: "checkpoint-nested-bus-child", input: song, chain: [echo],
      gain: dB(-1.5), pan: bipolar(-0.15),
    });
    return project({
      arrangement: song,
      master: master({
        input: bus({
          id: "checkpoint-nested-bus-root", input: child, chain: [room],
          gain: dB(-2.5), pan: bipolar(0.25),
        }),
      }).id("checkpoint-nested-bus-master"),
    });
  },

  // Two disjoint playable taps retain independent processor recurrence before
  // their post-chain faders are summed by an otherwise stateless root bus.
  "checkpoint-arrangement-parallel-bus-effects-project": () => {
    const lowVoice = instrument((context) => sine(context.note).mul(context.gate))
      .id("checkpoint-parallel-low-instrument");
    const highVoice = instrument((context) => saw(context.note).gain(dB(-9)).mul(context.gate))
      .id("checkpoint-parallel-high-instrument");
    const low = s(lowVoice).pattern("x ~ x x").id("checkpoint-parallel-low");
    const high = s(highVoice).pattern("~ x ~ x").id("checkpoint-parallel-high");
    const song = arrange(section("checkpoint-parallel-section", {
      length: bars(2), layers: [low, high],
    })).id("checkpoint-parallel-song");
    const echo = delayFx({
      time: ms(33), feedback: norm(0.4), damping: norm(0.2),
      stereo: "ping-pong", mix: norm(0.3), maxTail: ms(250),
    }).id("checkpoint-parallel-delay");
    const room = reverb({
      size: norm(0.5), decay: ms(580), damping: norm(0.41), predelay: ms(10),
      mix: norm(0.28), maxTail: ms(300),
    }).id("checkpoint-parallel-reverb");
    const lowBus = bus({
      id: "checkpoint-parallel-low-bus", input: low, chain: [echo],
      gain: dB(-1), pan: bipolar(-0.3),
    });
    const highBus = bus({
      id: "checkpoint-parallel-high-bus", input: high, chain: [room],
      gain: dB(-2), pan: bipolar(0.35),
    });
    return project({
      arrangement: song,
      master: master({
        input: bus({
          id: "checkpoint-parallel-root", input: [lowBus, highBus],
          gain: dB(-1.5), pan: bipolar(0.1),
        }),
      }).id("checkpoint-parallel-master"),
    });
  },

  // A post-fader send shares one placed source with its dry branch, then owns
  // independent delay/reverb recurrence before the root dry/wet sum.
  "checkpoint-arrangement-send-effects-project": () => {
    const voice = instrument((context) => sine(context.note).mul(context.gate))
      .id("checkpoint-send-instrument");
    const tone = s(voice).pattern("x ~ x x").id("checkpoint-send-tone");
    const song = arrange(section("checkpoint-send-section", {
      length: bars(2), layers: [tone],
    })).id("checkpoint-send-song");
    const source = bus({
      id: "checkpoint-send-source", input: tone,
      gain: dB(-2), pan: bipolar(-0.2),
    });
    const echo = delayFx({
      time: ms(35), feedback: norm(0.41), damping: norm(0.22),
      stereo: "ping-pong", mix: norm(0.34), maxTail: ms(250),
    }).id("checkpoint-send-delay");
    const room = reverb({
      size: norm(0.5), decay: ms(560), damping: norm(0.4), predelay: ms(9),
      mix: norm(0.29), maxTail: ms(300),
    }).id("checkpoint-send-reverb");
    const wet = send({
      id: "checkpoint-send-return", source, level: dB(-8), preFader: false,
      chain: [echo, room], gain: dB(-1), pan: bipolar(0.25),
    });
    return project({
      arrangement: song,
      master: master({
        input: bus({
          id: "checkpoint-send-root", input: [source, wet],
          gain: dB(-1.5), pan: bipolar(0.1),
        }),
      }).id("checkpoint-send-master"),
    });
  },

  // The root-bus mono-below crossover owns one causal low-side accumulator
  // before its otherwise stateless output fader.
  "checkpoint-arrangement-width-project": () => {
    const lowVoice = instrument((context) => sine(context.note).mul(context.gate))
      .id("checkpoint-width-low-instrument");
    const highVoice = instrument((context) => saw(context.note).gain(dB(-9)).mul(context.gate))
      .id("checkpoint-width-high-instrument");
    const low = s(lowVoice).pattern("x ~ x x").id("checkpoint-width-low");
    const high = s(highVoice).pattern("~ x ~ x").id("checkpoint-width-high");
    const song = arrange(section("checkpoint-width-section", {
      length: bars(2), layers: [low, high],
    })).id("checkpoint-width-song");
    const lowBus = bus({
      id: "checkpoint-width-low-bus", input: low,
      gain: dB(-1), pan: bipolar(-0.7),
    });
    const highBus = bus({
      id: "checkpoint-width-high-bus", input: high,
      gain: dB(-2), pan: bipolar(0.65),
    });
    const root = bus({
      id: "checkpoint-width-root", input: [lowBus, highBus],
      gain: dB(-2), pan: bipolar(0.2),
    }).width(norm(0.62), { monoBelow: hz(700) });
    return project({
      arrangement: song,
      master: master({ input: root }).id("checkpoint-width-master"),
    });
  },

  // One algorithmic room with every authored field explicit. The generated
  // record drives native reverb shape/hash validation independently of SDK
  // construction.
  "arrangement-reverb": () => {
    const hit = s(kick808({ decay: ms(40) }).id("reverb-fixture-kick"))
      .pattern("x ~ ~ ~")
      .id("reverb-fixture-hit");
    const song = arrange(section("reverb-fixture-section", { length: bars(1), layers: [hit] }))
      .id("reverb-fixture-song");
    const room = reverb({
      size: norm(0.65),
      decay: ms(1_400),
      damping: norm(0.3),
      predelay: ms(18),
      mix: norm(0.45),
      maxTail: ms(2_000),
    }).id("algorithmic-room");
    return project({
      arrangement: song,
      master: master({ input: bus({ id: "reverb-fixture-main", input: song, chain: [room] }) }),
    });
  },

  "arrangement-distortion": () => {
    const tone = notes(["A4"], { duration: beats(1) })
      .sound(instrument((voice) => sine(voice.note).mul(voice.gate)).id("distortion-voice"))
      .id("distortion-tone");
    const song = arrange(section("distortion-section", { length: beats(1), layers: [tone] }))
      .id("distortion-song");
    const drive = distortion({ drive: norm(0.7), kind: "tube", mix: norm(0.6) })
      .id("tube-drive");
    return project({
      arrangement: song,
      master: master({ input: bus({ id: "distortion-main", input: song, chain: [drive] }) }),
    });
  },

  // One source is routed dry and to an explicit pre-fader wet return. Native
  // validation treats the send as a dependency, but not as duplicate ordinary
  // arrangement coverage.
  "arrangement-send": () => {
    const drums = s(kick808({ decay: ms(80) }).id("send-kick"))
      .pattern("x ~ x ~")
      .id("send-drums");
    const song = arrange(section("send-section", { length: bars(1), layers: [drums] })).id("send-song");
    const dry = bus({ id: "send-dry", input: drums, gain: dB(-9) });
    const parallel = send({
      id: "send-return",
      source: dry,
      level: dB(-6),
      preFader: true,
      chain: [eq([{ type: "highpass", frequency: hz(30) }]).id("send-eq")],
      gain: dB(-3),
      pan: A.bipolar(-0.25),
    });
    return project({
      arrangement: song,
      master: master({ input: bus({ id: "send-main", input: [dry, parallel] }) }),
    });
  },

  // One bus is both an ordinary audible route and a detector dependency for a
  // second bus. The detector edge must not duplicate coverage or audible PCM.
  "arrangement-duck": () => {
    const drums = s(kick808({ decay: ms(70) }).id("duck-kick"))
      .pattern("x ~ x ~")
      .id("duck-drums");
    const bass = notes(["A2"], { duration: beats(4) })
      .sound(instrument((voice) => sine(voice.note).gain(dB(-12))).id("duck-bass-synth"))
      .id("duck-bass");
    const song = arrange(section("duck-section", { length: bars(1), layers: [drums, bass] })).id("duck-song");
    const drumsBus = bus({ id: "duck-drums-bus", input: drums });
    const bassBus = bus({ id: "duck-bass-bus", input: bass });
    const pumped = bassBus.duck(drumsBus, {
      amount: dB(-6),
      attack: ms(2),
      release: ms(140),
      hold: ms(20),
      detector: "peak",
      band: hz(30, 180),
    });
    return project({
      arrangement: song,
      master: master({ input: bus({ id: "duck-main", input: [drumsBus, pumped] }) }),
    });
  },

  // An unplaced trigger is compiled as a detector-only ghost, cycles from the
  // project origin, and carries its real instrument/graph/pattern records.
  "arrangement-ghost-duck": () => {
    const ghost = s(subtractive({
      oscillators: [{ wave: "sine" }],
      ampEnvelope: env.adsr({ attack: ms(1), decay: ms(10), sustain: norm(1), release: ms(90) }),
    }).id("ghost-duck-kick"))
      .pattern("x ~ ~ x")
      .id("ghost-duck-trigger");
    const bass = notes(["A2"], { duration: beats(4) })
      .sound(instrument((voice) => sine(voice.note).gain(dB(-12))).id("ghost-duck-bass-synth"))
      .id("ghost-duck-bass");
    const song = arrange(section("ghost-duck-section", { length: bars(1), layers: [bass] })).id("ghost-duck-song");
    const pumped = bus({ id: "ghost-duck-bass-bus", input: bass }).duck(ghost, {
      amount: dB(-6),
      attack: ms(1),
      release: ms(150),
      detector: "peak",
    });
    return project({
      arrangement: song,
      master: master({ input: bus({ id: "ghost-duck-main", input: pumped }) }),
      tempo: bpm(137),
    });
  },

  // Static mid/side width with a detector-preserving immutable transform and
  // a causal complementary side crossover.
  "arrangement-width": () => {
    const left = s(kick808({ decay: ms(80) }).id("width-left-voice"))
      .pattern("x ~ x ~")
      .id("width-left");
    const right = s(hat({ decay: ms(60) }).id("width-right-voice"))
      .pattern("~ x ~ x")
      .id("width-right");
    const song = arrange(section("width-section", { length: bars(1), layers: [left, right] })).id("width-song");
    const image = bus({
      id: "width-image",
      input: [
        bus({ id: "width-left-bus", input: left, pan: A.bipolar(-1) }),
        bus({ id: "width-right-bus", input: right, pan: A.bipolar(1) }),
      ],
    }).width(norm(0.65), { monoBelow: hz(180) });
    return project({
      arrangement: song,
      master: master({ input: image }),
      tempo: bpm(131),
    });
  },

  // A clip-only section plus one direct overlay. The lockfile below is the
  // ordinary compiler input that binds this SDK program to a deterministic
  // asset record; native fixture tests validate the emitted references and
  // graph hashes without requiring decoded PCM.
  "arrangement-clips": () => {
    const local = audioClip(sample("clips/source"), {
      sourceRange: sec(0.01, 0.09),
      start: beats(1),
      duration: beats(2),
      gain: dB(-6),
    }).fade({ in: ms(2), out: ms(3) }).id("local-clip");
    const direct = audioClip(sample("clips/source"), {
      start: beats(7),
      duration: beats(1),
    }).id("direct-clip");
    return routed(arrange(
      section("clip-section", { length: beats(2), layers: [local] }).repeat(2),
      direct,
    ).id("clip-song"));
  },
  "companion-waveform-transforms": () => {
    const source=sine(hz(220)).gain(dB(-12)).freeze({duration:ms(300)});
    const rate=audioClip(source,{duration:beats(.5)}).source(A.sec(.05,.25)).rate(A.ratio(1.5)).reverse().fade({in:ms(5),out:ms(10)}).id("wave-rate");
    const stretch=audioClip(source,{start:beats(.5),duration:beats(.5)}).stretch().transpose(A.semitones(5)).id("wave-stretch");
    return routed(arrange(rate,stretch));
  },
  "arrangement-materialization-clips": () => {
    const frozen = freeze(sine(hz(220)).gain(dB(-12)), {
      duration: ms(80), tail: ms(20), seed: "inherit",
    }).id("timeline-frozen-source");
    const local = audioClip(frozen, { duration: beats(1), gain: dB(-3) }).id("frozen-local");
    const direct = audioClip(frozen, { start: beats(2), duration: beats(1) }).id("frozen-direct");
    return routed(arrange(
      section("frozen-section", { length: beats(1), layers: [local] }).repeat(2),
      direct,
    ).id("frozen-song"));
  },
};

const fixtureLockfiles = {
  "convolve-project": {
    schemaVersion: "1",
    samples: {
      "irs/short": {
        logicalName: "irs/short",
        sourceHash: `sha256:${"3".repeat(64)}`,
        pcmHash: `sha256:${"4".repeat(64)}`,
        channels: 2,
        sampleRate: 48_000,
        frames: 128,
      },
    },
  },
  "arrangement-clips": {
    schemaVersion: "1",
    samples: {
      "clips/source": {
        logicalName: "clips/source",
        sourceHash: `sha256:${"1".repeat(64)}`,
        pcmHash: `sha256:${"2".repeat(64)}`,
        channels: 2,
        sampleRate: 48_000,
        frames: 4_800,
      },
    },
  },
};

for (const name of Object.keys(scenarios).filter(name => name.startsWith("sample-player-") && name !== "sample-player-seeded")) {
  fixtureLockfiles[name] = fixtureLockfiles["arrangement-clips"];
}

const check = process.argv.includes("--check");
const stale = [];
for (const [name, make] of Object.entries(scenarios)) {
  const path = resolve(import.meta.dirname, `../engine/tests/fixtures/${name}.ir.json`);
  const contents = `${compileProjectIr(make(), fixtureLockfiles[name]).canonicalJson}\n`;
  if (check) {
    const current = await readFile(path, "utf8").catch(() => null);
    if (current !== contents) stale.push(name);
  } else {
    await writeFile(path, contents);
  }
}

if (check && stale.length > 0) {
  throw new Error(`stale IR fixtures (run \`npm run fixtures\`): ${stale.join(", ")}`);
}
console.log(JSON.stringify({ ok: true, fixtures: Object.keys(scenarios).length, mode: check ? "check" : "write" }));
