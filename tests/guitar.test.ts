import { describe, expect, it } from 'vitest';
import { STANDARD_TAB, TUNINGS, arrangeEasiest, arrangeForGuitar, setTabString, stringChoices, tabFrets } from '../src/model/guitar';
import { toMusicXML } from '../src/model/musicxml';
import { midiOf } from '../src/model/pitch';
import { parseVoice } from '../src/model/tokens';
import { Score } from '../src/model/types';

const v = (s: string) => parseVoice(s).events;

const guitar = (voices: string[], tab = STANDARD_TAB): Score =>
  ({
    id: 's',
    title: 'Test',
    tempo: 100,
    time: [4, 4],
    key: 0,
    parts: [{ id: 'p', name: 'Guitar', staves: [{ clef: 'treble8vb' }], instrument: 'guitar', volume: 0, tab }],
    measures: [{ staves: [{ voices: voices.map(v) }] }],
    created: 0,
    updated: 0,
  }) as Score;

const piano = (rh: string[], lh: string[], chords?: string[]): Score =>
  ({
    id: 'p',
    title: 'Piece',
    tempo: 100,
    time: [4, 4],
    key: 0,
    parts: [{ id: 'p', name: 'Piano', staves: [{ clef: 'treble' }, { clef: 'bass' }], instrument: 'piano', volume: 0 }],
    measures: rh.map((r, i) => ({ staves: [{ voices: [v(r)] }, { voices: [v(lh[i] ?? 'R')] }], ...(chords?.[i] ? { chords: [{ beat: 1, text: chords[i] }] } : {}) })),
    created: 0,
    updated: 0,
  }) as Score;

/** "string:fret" of every note, event by event. */
const shapes = (s: Score) => {
  const f = tabFrets(s);
  return s.measures.flatMap((m) =>
    m.staves.flatMap((st) => st.voices.flatMap((vv) => vv.filter((e) => !e.rest).map((e) => e.pitches.map((_, k) => { const x = f.get(`${e.id}|${k}`); return x ? `${x.string}:${x.fret}` : 'x'; }).join(' ')))),
  );
};

describe('strings and frets', () => {
  it('plays a tune in first position, using open strings', () => {
    expect(shapes(guitar(['G3/q C4/q E4/q G4/q']))).toEqual(['3:0', '2:1', '1:0', '1:3']);
  });

  it('finds the open C chord', () => {
    expect(shapes(guitar(['C3+E3+G3+C4+E4/w']))).toEqual(['5:3 4:2 3:0 2:1 1:0']);
  });

  it('counts frets from the capo, and follows the tuning', () => {
    expect(shapes(guitar(['A3/q B3/q C#4/q D4/q'], { tuning: STANDARD_TAB.tuning, capo: 2 }))).toEqual(['3:0', '3:2', '2:0', '2:1']);
    expect(shapes(guitar(['D2/w'], { tuning: TUNINGS.find((t) => t.id === 'dropD')!.notes, capo: 0 }))).toEqual(['6:0']);
  });

  it('keeps a tied note on its string, and leaves out notes the guitar cannot reach', () => {
    expect(shapes(guitar(['E4/h~ E4/h']))).toEqual(['1:0', '1:0']);
    expect(shapes(guitar(['C2/w']))).toEqual(['x']);
  });

  it('does not strike a string that is still ringing', () => {
    // the bass rings for the whole measure, so the tune stays off its string
    const s = shapes(guitar(['B3/q C4/q D4/q E4/q', 'E2/w']));
    expect(s[4]).toBe('6:0');
    expect(s.slice(0, 4).every((x) => !x.startsWith('6:'))).toBe(true);
  });
});

describe('fingerstyle guitar version', () => {
  it('puts the tune over the bass, in guitar range, and keeps everything playable', () => {
    const src = piano(['C6/q E6/q G6/q C7/q', 'B5/h C6/h'], ['C2/h G1/h', 'G1/h C2/h']);
    const { score: g, dropped } = arrangeForGuitar(src, STANDARD_TAB);
    expect(g.parts).toHaveLength(1);
    expect(g.parts[0].tab).toBeDefined();
    expect(g.title).toBe('Piece (guitar)');
    const [tune, bass] = g.measures[0].staves[0].voices;
    // a tune this high moves down an octave or two, the bass up into reach of the low E string
    const tops = tune.map((e) => midiOf(e.pitches[0]));
    expect(Math.max(...tops)).toBeLessThanOrEqual(81);
    expect(bass.every((e) => e.rest || midiOf(e.pitches[0]) >= 40)).toBe(true);
    expect(midiOf(bass[0].pitches[0]) % 12).toBe(0);
    expect(dropped).toBe(0);
    expect(shapes(g).every((x) => !x.includes('x'))).toBe(true);
  });

  it('makes a bass line from the chord symbols of a single tune', () => {
    const src = piano(['E5/h D5/h', 'C5/w'], [], ['C', 'G7']);
    src.parts[0].staves = [{ clef: 'treble' }];
    src.measures.forEach((m) => (m.staves = [m.staves[0]]));
    const { score: g, bassFrom } = arrangeForGuitar(src, STANDARD_TAB);
    expect(bassFrom).toBe('chords');
    const bass = g.measures.map((m) => m.staves[0].voices[1][0].pitches[0]);
    expect(bass.map((p) => p.step)).toEqual(['C', 'G']);
    // and a chord note under the tune where each chord starts
    expect(g.measures[0].staves[0].voices[0][0].pitches.length).toBe(2);
  });

  it('refuses a piece with no notes', () => {
    expect(() => arrangeForGuitar(piano(['R'], ['R']), STANDARD_TAB)).toThrow();
  });
});

describe('tab in MusicXML', () => {
  it('draws a tab staff under the part, with string and fret for each note', () => {
    const s = guitar(['G3/q C4/q E4/q G4/q']);
    const { xml, eventKeys } = toMusicXML(s);
    expect(xml).toContain('<staves>2</staves>');
    expect(xml).toContain('<sign>TAB</sign>');
    expect(xml).toContain('<staff-tuning line="1"><tuning-step>E</tuning-step><tuning-octave>2</tuning-octave></staff-tuning>');
    expect(xml).toContain('<technical><string>2</string><fret>1</fret></technical>');
    // each note is found on both staves
    const first = s.measures[0].staves[0].voices[0][0].id;
    expect([...eventKeys.values()].filter((id) => id === first)).toHaveLength(2);
  });

  it('can draw the tab alone', () => {
    const { xml } = toMusicXML(guitar(['E4/w'], { ...STANDARD_TAB, only: true }));
    expect(xml).not.toContain('<staves>');
    expect(xml).not.toContain('<sign>G</sign>');
    expect(xml).toContain('<fret>0</fret>');
  });
});

describe('strings picked by hand', () => {
  it('lists every string a note can be played on', () => {
    expect(stringChoices(STANDARD_TAB, 64)).toEqual([
      { string: 1, fret: 0 },
      { string: 2, fret: 5 },
      { string: 3, fret: 9 },
      { string: 4, fret: 14 },
      { string: 5, fret: 19 },
    ]);
  });

  it('keeps a picked string, also for the notes tied to it', () => {
    let s = guitar(['E4/h~ E4/h']);
    s = setTabString(s, s.measures[0].staves[0].voices[0][0].id, 0, 2);
    expect(shapes(s)).toEqual(['2:5', '2:5']);
    s = setTabString(s, s.measures[0].staves[0].voices[0][0].id, 0, undefined);
    expect(shapes(s)).toEqual(['1:0', '1:0']);
  });

  it('plays a picked string even when the hand has to stretch for it', () => {
    let s = guitar(['C3+E3+G3+C4+E4/w']);
    s = setTabString(s, s.measures[0].staves[0].voices[0][0].id, 4, 2); // E4 on the B string, fret 5
    expect(shapes(s)[0]).toContain('2:5');
  });
});

describe('easier keys', () => {
  // a tune in E♭ with its bass: awkward as written
  const eflat = () => {
    const s = piano(['Bb4/q G4/q Eb4/q G4/q', 'Ab4/q F4/q D4/q F4/q', 'G4/q Eb4/q Bb3/q Eb4/q', 'Eb4/w'], ['Eb2/h Bb2/h', 'Bb1/h F2/h', 'Eb2/h G2/h', 'Eb2/w']);
    s.key = -3;
    return s;
  };

  it('keeps the piece as written when asked', () => {
    const a = arrangeEasiest(eflat(), STANDARD_TAB, 'keep');
    expect(a.capo).toBe(0);
    expect(a.semis).toBe(0);
  });

  it('finds a capo position or a key that is no harder than as written, and says so', () => {
    const keep = arrangeEasiest(eflat(), STANDARD_TAB, 'keep');
    const capo = arrangeEasiest(eflat(), STANDARD_TAB, 'capo');
    const key = arrangeEasiest(eflat(), STANDARD_TAB, 'key');
    expect(capo.cost).toBeLessThanOrEqual(keep.cost);
    expect(key.cost).toBeLessThanOrEqual(keep.cost);
    if (capo.capo) {
      expect(capo.score.parts[0].tab!.capo).toBe(capo.capo);
      expect(capo.score.notes![0]).toMatch(/^Capo on fret/);
      // with a capo the piece still sounds as written
      expect(capo.score.key).toBe(-3);
    }
    if (key.semis) expect(key.score.notes![0]).toMatch(/^Moved (up|down)/);
  });
});

describe('busy right hand', () => {
  it('fills in chords from a second voice where the tune is struck', () => {
    const s = piano(['E5/q D5/q C5/h'], ['C3/w']);
    s.measures[0].staves[0].voices.push(v('G4/q F4/q E4/h'));
    const { score: g } = arrangeForGuitar(s, STANDARD_TAB);
    const tune = g.measures[0].staves[0].voices[0];
    expect(tune[0].pitches.length).toBeGreaterThan(1);
    // filling sits under the tune, above the bass
    for (const e of tune) for (const p of e.pitches.slice(1)) expect(midiOf(p)).toBeLessThan(midiOf(e.pitches[0]));
  });
});

describe('capo and tuning on the page', () => {
  it('writes the capo and a non-standard tuning above the first measure', () => {
    expect(toMusicXML(guitar(['E4/w'], { ...STANDARD_TAB, capo: 3 })).xml).toContain('<words font-weight="bold">Capo 3</words>');
    const dropD = TUNINGS.find((t) => t.id === 'dropD')!;
    expect(toMusicXML(guitar(['E4/w'], { tuning: dropD.notes, capo: 2 })).xml).toContain(`Capo 2 · ${dropD.label}`);
    expect(toMusicXML(guitar(['E4/w'])).xml).not.toContain('font-weight="bold"');
  });
});
