// Guitar tab: which string and fret plays each note, and a fingerstyle guitar version of any piece
// (the tune on top, a bass line under it) that fits under one hand.
//
// Strings and frets are chosen for a whole passage at once: each onset gets a short list of ways to
// play it, scored by how comfortable the hand shape is, and the cheapest path through them is kept,
// counting how far the hand moves between onsets and which ringing notes would be cut short.
import { chordIntervals, parseChord } from './chords';
import { decompose, eventTicks } from './duration';
import { keyAt, measureLengths, restsFor, timeAt } from './fix';
import { keyName, midiOf, spellMidi, transposeKey } from './pitch';
import { transposeScore } from './transpose';
import { findEvent, getEvent } from './edit';
import { GuitarTab, Measure, NoteEvent, Pitch, Score, cloneScore, newId } from './types';

export const TUNINGS: { id: string; label: string; notes: number[] }[] = [
  { id: 'standard', label: 'Standard (E A D G B E)', notes: [40, 45, 50, 55, 59, 64] },
  { id: 'dropD', label: 'Drop D (D A D G B E)', notes: [38, 45, 50, 55, 59, 64] },
  { id: 'halfDown', label: 'Half step down (E♭ A♭ D♭ G♭ B♭ E♭)', notes: [39, 44, 49, 54, 58, 63] },
  { id: 'dadgad', label: 'DADGAD', notes: [38, 45, 50, 55, 57, 62] },
  { id: 'openG', label: 'Open G (D G D G B D)', notes: [38, 43, 50, 55, 59, 62] },
  { id: 'openD', label: 'Open D (D A D F♯ A D)', notes: [38, 45, 50, 54, 57, 62] },
];

export const STANDARD_TAB: GuitarTab = { tuning: TUNINGS[0].notes, capo: 0 };

/** Highest fret, counted from the nut. */
export const MAX_FRET = 19;

/** String 1 is the highest, as tab and MusicXML number them. Frets are counted from the capo. */
export interface Fret {
  string: number;
  fret: number;
}

type Role = 'top' | 'bass' | 'inner';

interface Note {
  /** `${eventId}|${pitchIdx}` */
  key: string;
  midi: number;
  /** when it stops sounding (ties followed) */
  end: number;
  role: Role;
  /** cost of leaving the note out */
  drop: number;
  /** string chosen by hand (tab number, 1 = highest) */
  fixed?: number;
}

interface Group {
  at: number;
  order: number;
  /** highest first */
  notes: Note[];
}

interface Way {
  /** string index (0 = lowest) of each note of the group, null = left out */
  strings: (number | null)[];
  cost: number;
  /** frets the first finger could sit on to reach every fretted note; null when only open strings are used */
  hand: [number, number] | null;
}

interface Timed {
  e: NoteEvent;
  at: number;
  end: number;
}

/** Each voice of one staff, through the whole piece, with ticks from the start. */
function voiceLines(score: Score, staff: number): Timed[][] {
  const lens = measureLengths(score);
  const lines: Timed[][] = [];
  let base = 0;
  score.measures.forEach((m, mi) => {
    (m.staves[staff]?.voices ?? []).forEach((v, vi) => {
      const line = (lines[vi] ??= []);
      let tick = 0;
      for (const e of v) {
        const t = eventTicks(e, lens[mi]);
        line.push({ e, at: base + tick, end: base + tick + t });
        tick += t;
      }
    });
    base += lens[mi];
  });
  return lines;
}

type Info = (voice: number, e: NoteEvent, pitchIdx: number) => { role: Role; drop: number };

/**
 * Notes grouped by when they are struck. A note tied from the one before is not struck again: it
 * keeps the string of the note it is tied from (`follow`), which rings on in the meantime.
 */
function strikeGroups(lines: Timed[][], info: Info): { groups: Group[]; follow: Map<string, string> } {
  const groups = new Map<string, Group>();
  const follow = new Map<string, string>();
  const notes = new Map<string, Note>();
  lines.forEach((line, vi) => {
    let tied = new Map<number, string>();
    line.forEach(({ e, at, end }, ei) => {
      if (e.rest) {
        tied = new Map();
        return;
      }
      const next = new Map<number, string>();
      e.pitches.forEach((p, pi) => {
        const midi = midiOf(p);
        const key = `${e.id}|${pi}`;
        const from = e.grace ? undefined : tied.get(midi);
        if (from) {
          follow.set(key, from);
          const root = notes.get(from);
          if (root) root.end = Math.max(root.end, end);
          if (root && root.fixed === undefined && p.tabString) root.fixed = p.tabString;
          if (p.tie) next.set(midi, from);
          return;
        }
        const n: Note = { key, midi, end, ...info(vi, e, pi), ...(p.tabString ? { fixed: p.tabString } : {}) };
        notes.set(key, n);
        // grace notes are struck on their own, just before the note they lead to
        const gk = e.grace ? `${at}g${vi}.${ei}` : String(at);
        let g = groups.get(gk);
        if (!g) groups.set(gk, (g = { at, order: e.grace ? at - 0.5 + ei * 1e-6 : at, notes: [] }));
        g.notes.push(n);
        if (p.tie && !e.grace) next.set(midi, key);
      });
      if (!e.grace) tied = next;
    });
  });
  const list = [...groups.values()].sort((a, b) => a.order - b.order);
  for (const g of list) g.notes.sort((a, b) => b.midi - a.midi);
  return { groups: list, follow };
}

const KEEP = 40;

/** The cheapest few ways to play one group. */
function ways(g: Group, open: number[], top: number, maxNotes: number): Way[] {
  const notes = g.notes;
  const strings: (number | null)[] = notes.map(() => null);
  const used = open.map(() => false);
  const out: Way[] = [];
  let budget = 20000;
  // a string picked by hand is kept, if the note can be played on it at all
  const fixed = notes.map((n) => {
    const s = n.fixed === undefined ? -1 : open.length - n.fixed;
    return s >= 0 && s < open.length && n.midi - open[s] >= 0 && n.midi - open[s] <= top ? s : null;
  });
  const lenient = fixed.some((s) => s !== null);
  const rec = (i: number, played: number, dropped: number) => {
    if (budget-- <= 0) return;
    if (i === notes.length) {
      const w = judge(notes, strings, open, dropped, lenient);
      if (w) out.push(w);
      return;
    }
    const n = notes[i];
    if (played < maxNotes || fixed[i] !== null)
      for (let s = open.length - 1; s >= 0; s--) {
        const f = n.midi - open[s];
        if (used[s] || f < 0 || f > top || (fixed[i] !== null && s !== fixed[i])) continue;
        used[s] = true;
        strings[i] = s;
        rec(i + 1, played + 1, dropped);
        used[s] = false;
      }
    if (fixed[i] !== null) return;
    strings[i] = null;
    rec(i + 1, played, dropped + n.drop);
  };
  rec(0, 0, 0);
  if (!out.length) out.push({ strings: notes.map(() => null), cost: notes.reduce((c, n) => c + n.drop, 0), hand: null });
  out.sort((a, b) => a.cost - b.cost);
  return out.slice(0, KEEP);
}

/** How awkward a hand shape is, or null if one hand can't make it (`lenient`: very costly instead, for a string picked by hand). */
function judge(notes: Note[], strings: (number | null)[], open: number[], dropped: number, lenient = false): Way | null {
  let cost = dropped;
  const frets = strings.map((s, i) => (s === null ? -1 : notes[i].midi - open[s]));
  const fretted = frets.filter((f) => f > 0);
  let hand: [number, number] | null = null;
  if (fretted.length) {
    const lo = Math.min(...fretted);
    const hi = Math.max(...fretted);
    // four fingers over four frets; a fret wider up the neck, where frets are narrower
    const reach = lo >= 5 ? 4 : 3;
    // several notes on the lowest fret can share one finger laid across them
    if (hi - lo > reach || fretted.filter((f) => f > lo).length + 1 > 4) {
      if (!lenient) return null;
      cost += 15;
    }
    hand = [Math.max(1, hi - reach), lo];
    cost += (hi - lo) * 0.35;
    for (const f of fretted) cost += 0.3 + f * 0.1 + (f > 12 ? (f - 12) * 0.25 : 0);
  }
  const played = strings.filter((s) => s !== null).length;
  const half = open.length / 2;
  for (let i = 0; i < notes.length; i++) {
    const s = strings[i];
    if (s === null) continue;
    // a higher note on a lower string makes the fingers cross
    for (let j = i + 1; j < notes.length; j++) {
      const t = strings[j];
      if (t !== null && t > s && notes[i].midi > notes[j].midi) cost += 2;
    }
    if (played > 1) {
      // fingerpicking: the thumb takes the bass on the low strings, the fingers the tune on the high ones
      if (notes[i].role === 'top' && s < half) cost += 0.5 * (half - s);
      if (notes[i].role === 'bass' && s >= half) cost += 0.7 * (s - half + 1);
    }
  }
  return { strings: [...strings], cost, hand };
}

/** Cost of going from one way of playing a group to the next. */
function move(a: Way, ga: Group, b: Way, gb: Group, open: number[]): number {
  let cost = 0;
  if (a.hand && b.hand) {
    // the hand only moves when no one position reaches both
    const gap = Math.max(0, b.hand[0] - a.hand[1], a.hand[0] - b.hand[1]);
    if (gap) cost += 0.6 + 0.3 * gap;
  }
  const bFrets = b.strings.flatMap((s, i) => (s === null ? [] : [gb.notes[i].midi - open[s]])).filter((f) => f > 0);
  a.strings.forEach((s, i) => {
    if (s === null || ga.notes[i].end <= gb.at) return;
    // striking a string that is still ringing cuts it off
    if (b.strings.includes(s)) cost += 3;
    // a held note has to stay under its finger
    const f = ga.notes[i].midi - open[s];
    if (f > 0 && bFrets.length && Math.max(f, ...bFrets) - Math.min(f, ...bFrets) > 4) cost += 2.5;
  });
  return cost;
}

/**
 * Strings and frets for every note of some voices, by `${eventId}|${pitchIdx}` (null = left out),
 * and how hard the whole passage is to play that way.
 */
function place(lines: Timed[][], tab: GuitarTab, maxNotes: number, info: Info): { frets: Map<string, Fret | null>; cost: number } {
  const open = tab.tuning.map((m) => m + tab.capo);
  const top = MAX_FRET - tab.capo;
  const { groups, follow } = strikeGroups(lines, info);
  const options = groups.map((g) => ways(g, open, top, maxNotes));
  // cheapest path through the options, one group at a time
  let prev: number[] = [];
  const back: number[][] = [];
  options.forEach((opts, gi) => {
    const cur: number[] = [];
    const from: number[] = [];
    opts.forEach((w, k) => {
      let best = 0;
      let bestJ = -1;
      if (gi > 0) {
        best = Infinity;
        options[gi - 1].forEach((pw, j) => {
          const c = prev[j] + move(pw, groups[gi - 1], w, groups[gi], open);
          if (c < best) {
            best = c;
            bestJ = j;
          }
        });
      }
      cur[k] = best + w.cost;
      from[k] = bestJ;
    });
    prev = cur;
    back.push(from);
  });
  const out = new Map<string, Fret | null>();
  const cost = prev.length ? Math.min(...prev) : 0;
  let k = prev.indexOf(cost);
  for (let gi = groups.length - 1; gi >= 0 && k >= 0; gi--) {
    const w = options[gi][k];
    groups[gi].notes.forEach((n, i) => {
      const s = w.strings[i];
      out.set(n.key, s === null ? null : { string: open.length - s, fret: n.midi - open[s] });
    });
    k = back[gi][k];
  }
  for (const [key, from] of follow) out.set(key, out.get(from) ?? null);
  return { frets: out, cost };
}

/** Highest note of the first voice is the tune, lowest of the last voice the bass. */
function rolesByVoice(lineCount: number): Info {
  return (vi, e, pi) => {
    const midis = e.pitches.map(midiOf);
    const m = midis[pi];
    const high = m === Math.max(...midis);
    const low = m === Math.min(...midis);
    const role: Role = lineCount > 1 ? (vi === 0 && high ? 'top' : vi === lineCount - 1 && low ? 'bass' : 'inner') : high ? 'top' : low ? 'bass' : 'inner';
    return { role, drop: 30 };
  };
}

/** Where each note of the parts drawn with tab is played, by `${eventId}|${pitchIdx}`; null = out of reach. */
export function tabFrets(score: Score): Map<string, Fret | null> {
  const out = new Map<string, Fret | null>();
  let staff = 0;
  for (const part of score.parts) {
    if (part.tab && part.staves.length === 1) {
      const lines = voiceLines(score, staff);
      for (const [k, v] of place(lines, part.tab, part.tab.tuning.length, rolesByVoice(lines.length)).frets) out.set(k, v);
    }
    staff += part.staves.length;
  }
  return out;
}

// ---------------- fingerstyle arrangement ----------------

const midisOf = (e: NoteEvent) => (e.rest ? [] : e.pitches.map(midiOf));

/** The voice of a staff in one measure whose notes sit highest (or lowest). */
function pickVoice(m: Measure, staff: number, highest: boolean): NoteEvent[] | null {
  let best: NoteEvent[] | null = null;
  let bestAvg = 0;
  for (const v of m.staves[staff]?.voices ?? []) {
    const ms = v.flatMap(midisOf);
    if (!ms.length) continue;
    const avg = ms.reduce((a, b) => a + b, 0) / ms.length;
    if (!best || (highest ? avg > bestAvg : avg < bestAvg)) {
      best = v;
      bestAvg = avg;
    }
  }
  return best ?? m.staves[staff]?.voices[0] ?? null;
}

function shiftOctave(p: Pitch, by: number): Pitch {
  return { ...p, octave: p.octave + by };
}

/**
 * Move a whole line by octaves so most of it sits in [lo, hi], then fold single notes still out of
 * the guitar's reach (`low`..`high`) back in. `ref` picks the notes the line is judged by.
 */
function fitLine(line: NoteEvent[][], lo: number, hi: number, low: number, high: number, ref: (e: NoteEvent) => number[]) {
  const ms = line.flat().flatMap(ref);
  let best = 0;
  let bestPen = Infinity;
  for (const k of [0, -1, 1, -2, 2]) {
    const pen = ms.reduce((a, m) => a + Math.max(0, lo - (m + 12 * k)) + Math.max(0, m + 12 * k - hi), 0);
    if (pen < bestPen - 1e-9) {
      bestPen = pen;
      best = k;
    }
  }
  for (const v of line)
    for (const e of v) {
      const seen = new Set<number>();
      e.pitches = e.pitches
        .map((p) => {
          let q = shiftOctave(p, best);
          while (midiOf(q) < low) q = shiftOctave(q, 1);
          while (midiOf(q) > high) q = shiftOctave(q, -1);
          return q;
        })
        .filter((p) => !seen.has(midiOf(p)) && !!seen.add(midiOf(p)));
    }
}

/** A bass note for each chord symbol, held until the next one; each measure strikes it again. */
function chordBass(score: Score, lens: number[], low: number): NoteEvent[][] {
  let carry: ReturnType<typeof parseChord> = null;
  const times = timeAt(score);
  return score.measures.map((m, mi) => {
    const den = times[mi][1];
    const starts: { tick: number; chord: NonNullable<ReturnType<typeof parseChord>> }[] = [];
    for (const c of [...(m.chords ?? [])].sort((a, b) => a.beat - b.beat)) {
      const pc = parseChord(c.text);
      const tick = Math.max(0, Math.round(((c.beat - 1) * 4 * 96) / den));
      if (pc && tick < lens[mi]) starts.push({ tick, chord: pc });
    }
    if (carry && (!starts.length || starts[0].tick > 0)) starts.unshift({ tick: 0, chord: carry });
    if (starts.length) carry = starts[starts.length - 1].chord;
    if (!starts.length) return restsFor(lens[mi]);
    const out: NoteEvent[] = starts[0].tick > 0 ? restsFor(starts[0].tick) : [];
    starts.forEach(({ tick, chord }, i) => {
      const len = (starts[i + 1]?.tick ?? lens[mi]) - tick;
      const step = chord.bass ?? chord.root;
      const alter = chord.bass ? chord.bassAlter ?? 0 : chord.rootAlter;
      let p: Pitch = { step, alter, octave: 1 };
      while (midiOf(p) < low) p = shiftOctave(p, 1);
      const parts = decompose(len);
      parts.forEach((d, j) => {
        out.push({ id: newId(), pitches: [{ ...p, ...(j < parts.length - 1 ? { tie: true } : {}) }], dur: d.dur, dots: d.dots, ...(d.triplet ? { triplet: true } : {}) });
      });
    });
    return out;
  });
}

/** Onset tick (from the start of its measure) of every event of a voice. */
function onsets(v: NoteEvent[], len: number): Map<NoteEvent, number> {
  const out = new Map<NoteEvent, number>();
  let tick = 0;
  for (const e of v) {
    out.set(e, tick);
    tick += eventTicks(e, len);
  }
  return out;
}

/** The event of a voice sounding at `tick` (not a grace note). */
function soundingAt(v: NoteEvent[], at: Map<NoteEvent, number>, tick: number, len: number): NoteEvent | undefined {
  return v.find((e) => !e.grace && at.get(e)! <= tick && at.get(e)! + eventTicks(e, len) > tick);
}

export interface Arrangement {
  score: Score;
  /** notes left out because they would not fit under the hand */
  dropped: number;
  bassFrom: 'part' | 'chords' | 'none';
  /** how hard it is to play (lower is easier), for comparing keys and capo positions */
  cost: number;
  capo: number;
  /** semitones the piece was moved to an easier key */
  semis: number;
}

/**
 * A fingerstyle guitar version of a piece, as a new score: the tune (the highest part) on top, and
 * under it the bass of the lowest part – or, for a single tune with chord symbols, the root of each
 * chord plus one chord note under the tune. Both are moved into the guitar's range, and notes that
 * can't be played together with one hand and four plucking fingers are left out.
 */
export function arrangeForGuitar(score: Score, tab: GuitarTab): Arrangement {
  const lens = measureLengths(score);
  const keys = keyAt(score);
  const low = Math.min(...tab.tuning) + tab.capo;
  const high = Math.max(...tab.tuning) + 17;

  const staves: number[] = [];
  let off = 0;
  for (const p of score.parts) {
    p.staves.forEach((_, si) => {
      const has = score.measures.some((m) => m.staves[off + si]?.voices.some((v) => v.some((e) => !e.rest && e.pitches.length)));
      if (!p.hidden && !p.muted && has) staves.push(off + si);
    });
    off += p.staves.length;
  }
  if (!staves.length) throw new Error('There are no notes to arrange.');
  const tuneStaff = staves[0];
  const bassStaff = staves.length > 1 ? staves[staves.length - 1] : null;

  const copy = (v: NoteEvent[] | null, len: number): NoteEvent[] =>
    v ? v.map((e) => ({ ...structuredClone(e), ottava: undefined, ottavaEnd: undefined })) : restsFor(len);

  // the tune, with the other notes of its chords as optional filling
  const tuneSrc = score.measures.map((m) => pickVoice(m, tuneStaff, true));
  const tune = tuneSrc.map((v, mi) => copy(v, lens[mi]));
  for (const v of tune) for (const e of v) e.pitches.sort((a, b) => midiOf(b) - midiOf(a));
  fitLine(tune, 52, 72, low, high, (e) => (e.rest || !e.pitches.length ? [] : [midiOf(e.pitches[0])]));

  // the bass
  let bassFrom: Arrangement['bassFrom'] = 'none';
  let bass: NoteEvent[][] | null = null;
  const bassSrc = bassStaff === null ? [] : score.measures.map((m) => pickVoice(m, bassStaff, false));
  if (bassStaff !== null) {
    bassFrom = 'part';
    bass = bassSrc.map((v, mi) => copy(v, lens[mi]));
    for (const v of bass)
      for (const e of v) {
        e.lyric = undefined;
        // the lowest note, and the top two notes of a chord over it as filling
        const ps = e.pitches.sort((a, b) => midiOf(a) - midiOf(b));
        e.pitches = ps.length > 3 ? [ps[0], ...ps.slice(-2)] : ps;
      }
    fitLine(bass, low, low + 14, low, high, (e) => (e.rest || !e.pitches.length ? [] : [midiOf(e.pitches[0])]));
  } else if (score.measures.some((m) => m.chords?.length)) {
    bassFrom = 'chords';
    bass = chordBass(score, lens, low);
    // one chord note between the bass and the tune where a chord starts
    let carry: ReturnType<typeof parseChord> = null;
    score.measures.forEach((m, mi) => {
      const at = onsets(tune[mi], lens[mi]);
      const bat = onsets(bass![mi], lens[mi]);
      for (const e of bass![mi]) {
        if (e.rest || !e.pitches.length) continue;
        const tick = bat.get(e)!;
        const chord = chordAt(score, mi, tick) ?? carry;
        const t = tune[mi].find((x) => !x.grace && !x.rest && x.pitches.length && at.get(x) === tick);
        if (!t) continue;
        if (!chord) continue;
        carry = chord;
        const root = midiOf({ step: chord.root, alter: chord.rootAlter, octave: 0 }) % 12;
        const tones = chordIntervals(chord.quality).map((i) => (root + i) % 12);
        const topMidi = midiOf(t.pitches[0]);
        const bassMidi = midiOf(e.pitches[0]);
        let pick = -1;
        for (let m2 = topMidi - 3; m2 > bassMidi + 4; m2--)
          if (tones.includes(m2 % 12) && m2 % 12 !== bassMidi % 12) {
            pick = m2;
            break;
          }
        if (pick > 0) t.pitches.push(spellMidi(pick, keys[mi]));
      }
    });
  }

  // the other voices of the tune's staff and the parts in between fill in chords where the tune or
  // the bass is struck, as notes just under the tune
  score.measures.forEach((m, mi) => {
    const len = lens[mi];
    const at = onsets(tune[mi], len);
    const bat = bass ? onsets(bass[mi], len) : new Map<NoteEvent, number>();
    for (const staff of staves)
      for (const v of m.staves[staff]?.voices ?? []) {
        if (v === tuneSrc[mi] || v === bassSrc[mi]) continue;
        const vat = onsets(v, len);
        for (const e of v) {
          if (e.rest || e.grace || !e.pitches.length) continue;
          const tick = vat.get(e)!;
          const t = soundingAt(tune[mi], at, tick, len);
          const b = bass ? soundingAt(bass[mi], bat, tick, len) : undefined;
          const tuneOn = t && !t.rest && t.pitches.length ? t : undefined;
          const bassOn = b && !b.rest && b.pitches.length ? b : undefined;
          const host = tuneOn && at.get(tuneOn) === tick ? tuneOn : bassOn && bat.get(bassOn) === tick ? bassOn : undefined;
          if (!host) continue;
          const floor = bassOn ? midiOf(bassOn.pitches[0]) : low - 1;
          const ceiling = tuneOn ? midiOf(tuneOn.pitches[0]) : Math.min(high, floor + 19);
          for (const p of e.pitches) {
            let q: Pitch = { step: p.step, alter: p.alter, octave: p.octave };
            while (midiOf(q) >= ceiling) q = shiftOctave(q, -1);
            while (midiOf(q) + 12 < ceiling) q = shiftOctave(q, 1);
            if (midiOf(q) <= floor || host.pitches.length >= 4 || host.pitches.some((x) => midiOf(x) === midiOf(q))) continue;
            host.pitches.push(q);
          }
        }
      }
  });

  // the bass stays under the tune: an octave down if there is room, otherwise left out
  if (bass)
    score.measures.forEach((_, mi) => {
      const len = lens[mi];
      const at = onsets(tune[mi], len);
      const bat = onsets(bass![mi], len);
      for (const e of bass![mi]) {
        if (e.rest || !e.pitches.length) continue;
        const t = soundingAt(tune[mi], at, bat.get(e)!, len);
        if (!t || t.rest || !t.pitches.length) continue;
        const topMidi = midiOf(t.pitches[0]);
        let p = e.pitches[0];
        if (midiOf(p) >= topMidi && midiOf(p) - 12 >= low) p = shiftOctave(p, -1);
        if (midiOf(p) >= topMidi) e.pitches = [];
        else {
          // filling notes go between the bass and the tune
          e.pitches = [p, ...e.pitches.slice(1).filter((q) => midiOf(q) > midiOf(p) && midiOf(q) < topMidi)];
          t.pitches = t.pitches.filter((q, i) => i === 0 || midiOf(q) > midiOf(p));
        }
        if (!e.pitches.length) Object.assign(e, { rest: true, tie: undefined });
      }
    });

  const arranged: Score = {
    ...structuredClone(score),
    id: newId('s'),
    title: `${score.title} (guitar)`,
    created: Date.now(),
    updated: Date.now(),
    source: undefined,
    parts: [{ id: newId('p'), name: 'Guitar', staves: [{ clef: 'treble8vb' }], instrument: 'guitar', volume: 0, tab: { tuning: [...tab.tuning], capo: tab.capo } }],
    measures: score.measures.map((m, mi) => ({ ...structuredClone(m), staves: [{ voices: bass ? [tune[mi], bass[mi]] : [tune[mi]] }] })),
  };

  // leave out what one hand and four plucking fingers can't play
  const lines = voiceLines(arranged, 0);
  const { frets: placed, cost } = place(lines, tab, 4, (vi, e, pi) => {
    if (vi === 1) return pi === 0 ? { role: 'bass', drop: 6 } : { role: 'inner', drop: 1.2 };
    return pi === 0 ? { role: 'top', drop: 25 } : { role: 'inner', drop: 1.2 };
  });
  let dropped = 0;
  for (const line of lines)
    for (const { e } of line) {
      if (e.rest) continue;
      const keep = e.pitches.filter((_, pi) => placed.get(`${e.id}|${pi}`) !== null);
      dropped += e.pitches.length - keep.length;
      e.pitches = keep;
      if (!keep.length) Object.assign(e, { rest: true, lyric: undefined });
    }
  // ties to a note that is no longer there
  for (const line of lines) {
    const real = line.filter(({ e }) => !e.grace);
    real.forEach(({ e }, i) => {
      const next = real[i + 1]?.e;
      for (const p of e.pitches) if (p.tie && !next?.pitches.some((q) => midiOf(q) === midiOf(p))) delete p.tie;
    });
  }
  const from = bassFrom === 'part' ? 'the bass from the lowest part' : bassFrom === 'chords' ? 'the bass from the chord symbols' : 'no bass (the piece has a single line and no chord symbols)';
  arranged.notes = [
    `Fingerstyle guitar version: the tune on top, ${from} underneath, moved into guitar range.${dropped ? ` ${dropped} note${dropped === 1 ? '' : 's'} that would not fit under one hand ${dropped === 1 ? 'was' : 'were'} left out.` : ''}`,
  ];
  return { score: arranged, dropped, bassFrom, cost, capo: tab.capo, semis: 0 };
}

export type KeyChoice = 'keep' | 'capo' | 'key';

/**
 * The guitar version that is easiest to play: as written, with the capo wherever it helps most (the
 * piece still sounds as written), or moved to another key. Staying as written wins unless another
 * way is clearly easier.
 */
export function arrangeEasiest(score: Score, tab: GuitarTab, choice: KeyChoice): Arrangement {
  if (choice === 'keep') return arrangeForGuitar(score, tab);
  const tries =
    choice === 'capo'
      ? [0, 1, 2, 3, 4, 5, 6, 7].map((c) => ({ src: score, tab: { ...tab, capo: c }, away: c, semis: 0 }))
      : [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, 6].map((n) => ({ src: transposeScore(score, n), tab, away: Math.abs(n), semis: n }));
  let best: Arrangement | null = null;
  let bestCost = Infinity;
  for (const t of tries) {
    const a = arrangeForGuitar(t.src, t.tab);
    const c = a.cost * (t.away ? 1.05 + 0.01 * t.away : 1);
    if (c < bestCost) {
      bestCost = c;
      best = { ...a, semis: t.semis };
    }
  }
  const a = best!;
  if (a.capo) a.score.notes!.unshift(`Capo on fret ${a.capo}: you play the shapes of ${keyName(transposeKey(score.key, -a.capo))}, and it sounds in ${keyName(score.key)} as written. The notes above the tab are written as they sound; the tab counts frets from the capo.`);
  if (a.semis) a.score.notes!.unshift(`Moved ${a.semis > 0 ? 'up' : 'down'} ${Math.abs(a.semis)} semitone${Math.abs(a.semis) === 1 ? '' : 's'}, to ${keyName(a.score.key)}, where it sits better on the guitar.`);
  return a;
}

/** The chord symbol in effect at `tick` of a measure, if one starts in it at or before then. */
function chordAt(score: Score, mi: number, tick: number) {
  const m = score.measures[mi];
  const den = timeAt(score)[mi][1];
  let found: ReturnType<typeof parseChord> = null;
  for (const c of [...(m.chords ?? [])].sort((a, b) => a.beat - b.beat)) {
    if (Math.round(((c.beat - 1) * 4 * 96) / den) <= tick) found = parseChord(c.text) ?? found;
  }
  return found;
}

/** Every string a note can be played on, highest string first. */
export function stringChoices(tab: GuitarTab, midi: number): Fret[] {
  const n = tab.tuning.length;
  const out: Fret[] = [];
  for (let s = n - 1; s >= 0; s--) {
    const fret = midi - tab.tuning[s] - tab.capo;
    if (fret >= 0 && fret <= MAX_FRET - tab.capo) out.push({ string: n - s, fret });
  }
  return out;
}

/** Play one note on a string picked by hand (undefined = let the tab choose again). */
export function setTabString(score: Score, id: string, pitchIdx: number, string: number | undefined): Score {
  const s = cloneScore(score);
  const loc = findEvent(s, id);
  const p = loc ? getEvent(s, loc)?.pitches[pitchIdx] : undefined;
  if (!p) return score;
  if (string === undefined) delete p.tabString;
  else p.tabString = string;
  return s;
}
