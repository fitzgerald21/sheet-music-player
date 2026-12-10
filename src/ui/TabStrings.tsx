import { Fret, stringChoices } from '../model/guitar';
import { midiOf, pitchToString } from '../model/pitch';
import { GuitarTab, Pitch } from '../model/types';

/** Pick the guitar string a selected note is played on in the tab. */
export function TabStrings({ tab, pitch, current, onPick }: { tab: GuitarTab; pitch: Pitch; current: Fret | null; onPick: (string: number | undefined) => void }) {
  const choices = stringChoices(tab, midiOf(pitch));
  const name = pitchToString(pitch).replace(/##/, '𝄪').replace(/#/, '♯').replace(/bb(?=\d)/, '𝄫').replace(/(?<=[A-G])b/, '♭');
  return (
    <div className="tab-bar" role="group" aria-label="Guitar string" onMouseDown={(e) => e.preventDefault()}>
      <span className="tab-bar-label">{name} on string</span>
      {choices.map((c) => (
        <button key={c.string} className={`chip ${current?.string === c.string ? 'on' : ''}`} onClick={() => onPick(c.string)} aria-pressed={current?.string === c.string} title={`String ${c.string}, fret ${c.fret}`}>
          {c.string}
          <small>fret {c.fret}</small>
        </button>
      ))}
      {!choices.length && <span className="hint">Out of the guitar’s reach in this tuning</span>}
      {pitch.tabString !== undefined && <button className="btn sm" onClick={() => onPick(undefined)}>Auto</button>}
    </div>
  );
}
