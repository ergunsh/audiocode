import assert from "node:assert/strict";
import test from "node:test";
import {
  AudioCodeError, beats, cycleRange, degreePitch, degrees, key, ms, norm, pitch, rational,
  scale, standalone, subtractive,
} from "../packages/sdk/src/index.js";
import { compileProjectIr } from "../packages/sdk/src/ir.js";

test("scales and keys are the modes the reference declares", () => {
  assert.deepEqual(scale("major").intervals, [0, 2, 4, 5, 7, 9, 11]);
  assert.deepEqual(scale("minor").intervals, [0, 2, 3, 5, 7, 8, 10]);
  assert.deepEqual(scale("dorian").intervals, [0, 2, 3, 5, 7, 9, 10]);
  assert.deepEqual(scale("mixolydian").intervals, [0, 2, 4, 5, 7, 9, 10]);
  assert.deepEqual(scale("phrygian").intervals, [0, 1, 3, 5, 7, 8, 10]);
  assert.deepEqual(scale("lydian").intervals, [0, 2, 4, 6, 7, 9, 11]);
  // A custom scale is accepted; a malformed one is not.
  assert.deepEqual(scale([0, 3, 7]).intervals, [0, 3, 7]);
  assert.equal(key("D", "minor").mode, "minor");
  assert.equal(key("D", scale([0, 3, 7])).mode, "custom");
  for (const bad of [() => scale("locrian" as never), () => scale([]), () => scale([0, 2, 2]), () => scale([0, 1.5] as never)]) {
    assert.throws(bad, (error: unknown) => error instanceof AudioCodeError && error.code === "UNKNOWN_SCALE");
  }
  assert.throws(() => key("H" as never, "major"), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_PITCH");
});

test("degrees are zero-based and wrap through the scale carrying the octave", () => {
  const c = key("C", "major");
  // 0 is the tonic, and the scale walks up in order.
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((d) => degreePitch(d, c, 4).midi), [60, 62, 64, 65, 67, 69, 71]);
  // Past the top it wraps an octave up; below zero, an octave down.
  assert.equal(degreePitch(7, c, 4).midi, 72);
  assert.equal(degreePitch(14, c, 4).midi, 84);
  assert.equal(degreePitch(-1, c, 4).midi, 59);
  assert.equal(degreePitch(-7, c, 4).midi, 48);
  // The octave option shifts the whole line without changing its shape.
  const shape = (octave: number) => [0, 2, 4].map((d) => degreePitch(d, c, octave).midi);
  assert.deepEqual(shape(3).map((m, i) => m - shape(3)[0]!), shape(5).map((m, i) => m - shape(5)[0]!));
  assert.equal(shape(5)[0]! - shape(3)[0]!, 24);
  // MIDI and frequency agree, which native validation cross-checks.
  assert.deepEqual(degreePitch(0, key("A", "minor"), 4), pitch("A4"));
  assert.throws(() => degreePitch(200, c, 4), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_PITCH");
  assert.throws(() => degreePitch(1.5, c, 4), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_PITCH");
});

test("a degree melody is an ordinary note pattern in the same notation", () => {
  const inst = subtractive({ oscillators: [{ wave: "saw" }] }).id("bass");
  const line = degrees("0 ~ 3 5", { key: key("D", "minor"), octave: 2 });
  const ir = compileProjectIr(standalone([line.sound(inst).id("line")])).ir;
  // D minor from D2: tonic 38, degree 3 is 43, degree 5 is 46.
  assert.deepEqual(
    ir.patterns.line!.events.map((event) => `${event.onset.numerator}/${event.onset.denominator}@${event.pitch.midi}`),
    ["0/1@38", "2/1@43", "3/1@46"],
  );
  // Without an explicit duration each note fills its slot.
  assert(ir.patterns.line!.events.every((event) => event.duration.numerator === "1" && event.duration.denominator === "1"));
  assert.equal(compileProjectIr(standalone([degrees("0 1", { key: key("C", "major") }).sound(inst).id("half")])).ir
    .patterns.half!.events[0]!.duration.numerator, "2");
  // An explicit duration overrides it.
  assert.equal(compileProjectIr(standalone([degrees("0 1 2 3", { key: key("C", "major"), duration: beats(4) }).sound(inst).id("long")])).ir
    .patterns.long!.events[0]!.duration.numerator, "4");

  // The rhythm operators work on a melody too, because it is the same notation.
  const euclid = degrees("0(3,8)", { key: key("C", "major") });
  assert.equal(euclid.query(cycleRange(rational(0n), rational(1n))).length, 3);
  const subdivided = degrees("[0 2] 4", { key: key("C", "major") });
  assert.deepEqual(
    subdivided.query(cycleRange(rational(0n), rational(1n))).map((event) => `${event.start.n}/${event.start.d}`),
    ["0/1", "1/4", "1/2"],
  );
  // An array of degrees is accepted as well as a string.
  assert.equal(degrees([0, 4, 7], { key: key("C", "major") }).query(cycleRange(rational(0n), rational(1n))).length, 3);
  // Negative degrees need no escaping.
  assert.equal(degrees("-1 0", { key: key("C", "major"), octave: 4 })
    .query(cycleRange(rational(0n), rational(1n)))[0]!.value.pitch.midi, 59);
});

test("a degree pattern is refused when it is not one", () => {
  assert.throws(() => degrees("0 1", {} as never), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_PATTERN");
  assert.throws(() => degrees("", { key: key("C", "major") }), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_MINI_NOTATION");
  // `x` belongs to the rhythm vocabulary, not the melodic one.
  assert.throws(() => degrees("x ~", { key: key("C", "major") }), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_MINI_NOTATION");
  assert.throws(() => degrees("{0, }", { key: key("C", "major") }), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_MINI_NOTATION");
  assert.throws(() => degrees("0 ~ 3", { key: key("C", "major"), octave: 1.5 }), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_PITCH");
});

import {chord,voicing} from "../packages/sdk/src/index.js";
import {NotePattern,cat,notes,pure,Pattern} from "../packages/sdk/src/index.js";

test("chord grammar resolves qualities, extensions, alterations and slash bass deterministically", () => {
  const cases:Record<string,number[]> = {
    C:[60,64,67], Cm:[60,63,67], Cmaj7:[60,64,67,71], C7:[60,64,67,70],
    Cdim7:[60,63,66,69], Caug:[60,64,68], Csus2:[60,62,67], Csus4:[60,65,67],
    C6:[60,64,67,69], Cmmaj7:[60,63,67,71], Dm9:[62,65,69,72,76], 'C#9':[61,65,68,71,75],
    C11:[60,64,67,70,74,77], C13:[60,64,67,70,74,77,81],
    'C7b5#5b9#9#11b13':[60,64,66,68,70,73,75,78,80],
    'C7b9b9':[60,64,67,70,73], 'C/E':[52,60,64,67], 'C/C':[60,64,67],
  };
  for(const [symbol,expected]of Object.entries(cases))assert.deepEqual(chord(symbol).pitches.map(p=>p.midi),expected,symbol);
  assert.deepEqual(chord('Dbmaj7'),chord('C#maj7'));
  assert.deepEqual(chord('Cmaj7',{octave:3}).pitches.map(p=>p.midi),[48,52,55,59]);
  const value=chord('Cm');assert.ok(Object.isFrozen(value)&&Object.isFrozen(value.pitches)&&value.pitches.every(Object.isFrozen));
  for(const symbol of ['', 'H7','Cb','C#5','Cb5','E#9','Cadd9','C7sus4','C/','C//E',' C','C ','C7xyz','C7(b9)',null,{}])
    assert.throws(()=>chord(symbol as never),{code:'CHORD_SYNTAX'});
  for(const o of [null,[],{unexpected:true},{[Symbol('unknown')]:true}])assert.throws(()=>chord('C',o as never),AudioCodeError);
  for(const octave of [null,1.5,NaN,10,-2])assert.throws(()=>chord('C',{octave:octave as never}),{code:'INVALID_PITCH'});
});

test("voicing preserves pitches, applies signed inversions and drop-two spread, and fits explicit ranges", () => {
  const c=chord('Cmaj7');
  assert.deepEqual(voicing(c),c);
  assert.deepEqual(voicing(c,{inversion:1}).pitches.map(p=>p.midi),[64,67,71,72]);
  assert.deepEqual(voicing(c,{inversion:-1}).pitches.map(p=>p.midi),[59,60,64,67]);
  assert.deepEqual(voicing(c,{spread:'open'}).pitches.map(p=>p.midi),[55,60,64,71]);
  assert.deepEqual(voicing(c,{range:[pitch('C3'),pitch('B3')]}).pitches.map(p=>p.midi),[48,52,55,59]);
  assert.deepEqual(voicing({pitches:[pitch('E4'),pitch('C4'),pitch('C4'),pitch('G4')]}),chord('C'));
  assert.throws(()=>voicing(c,{spread:'open',range:[pitch('C4'),pitch('B4')]}),{code:'INVALID_VOICING'});
  for(const o of [null,[],{spread:'wide'},{inversion:null},{inversion:1.5},{inversion:1e12},{range:[pitch('C5'),pitch('C4')]},{extra:1}])
    assert.throws(()=>voicing(c,o as never),AudioCodeError);
  for(const malformed of [null,{}, {pitches:[]},{pitches:[null]}, {pitches:[{midi:60,frequency:{unit:'hz',value:440}}]}])
    assert.throws(()=>voicing(malformed as never),AudioCodeError);
});

test("typed note composition snapshots every cycle and binds one instrument pool", () => {
  const composed=cat(notes(chord('Fm',{octave:3}).pitches),notes(chord('Db',{octave:3}).pitches)).seed(19).id('progression');
  const converted=NotePattern.from(composed);
  assert.deepEqual(converted.query(cycleRange(0,2)),composed.query(cycleRange(0,2)));
  const part=converted.sound(subtractive({oscillators:[{wave:"sine"}]}).voices(6)).cycles(2);
  const ir=compileProjectIr(standalone(part)).ir;
  assert.equal(Object.keys(ir.instruments).length,1);assert.equal(Object.keys(ir.patterns).length,1);
  assert.equal(Object.values(ir.patterns)[0]!.events.length,6);
  for(const invalid of [null,pure(null),cat(notes(['C4']),pure(null) as never),part])
    assert.throws(()=>NotePattern.from(invalid as never),AudioCodeError);
  const cyclic={kind:'rev',child:null} as unknown as {kind:'rev';child:Pattern<never>['_node']};cyclic.child=cyclic;
  assert.throws(()=>NotePattern.from(new Pattern(cyclic)),{code:'INVALID_PATTERN'});
  const atom=structuredClone(notes(['C4']).query(cycleRange(0,1))[0]!.value);
  const snapshot=NotePattern.from(pure(atom));
  Object.assign(atom.pitch,{midi:61,frequency:pitch('C#4').frequency});
  assert.equal(snapshot.query(cycleRange(0,1))[0]!.value.pitch.midi,60);
  const cycle={unit:'beats' as const,value:4};
  const cycleSnapshot=NotePattern.from(new Pattern(notes(['C4'])._node,{cycleLength:cycle}));
  cycle.value=8;assert.equal(cycleSnapshot._cycleLength.value,4);
  const shared=notes(['C4']);assert.equal(NotePattern.from(cat(shared,shared)).query(cycleRange(0,2)).length,2);
});
