/**
 * Standard MIDI File (.mid) から、アプリで弾く右手の音の列・伴奏・楽器・拍子・テンポを作る
 *
 * - トラックの役割:
 *   - "main_melody"（無ければ "melody" → 最初のノート入りトラックへフォールバック）: ノーツ表示・歌詞・ユーザー演奏
 *   - "melody"（main_melody が別にある場合）: ノーツ非表示・歌詞なし・自動再生のみ
 *   - "accompaniment"（その他トラック）: ノーツ非表示・歌詞なし・自動再生のみ
 * - トラック名（例: "melody:violin" / "accompaniment:piano"）または Program Change（GM音色番号）から楽器を判別する
 * - 音価・開始時刻は 32分音符単位（0.25 八分音符）へ丸め、DAW 特有のわずかなゲートタイム短縮を吸収する
 * - 運指番号（1〜5）は、曲の音域と前後の音の流れから動的計画法（DP）で自然な指使いを推察する
 */
import { freqOfMidi } from "./musicxml-song.js";

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const NOTE_JP = ["ド", "ド♯", "レ", "レ♯", "ミ", "ファ", "ファ♯", "ソ", "ソ♯", "ラ", "ラ♯", "シ"];
const FINGER_KEY_BY_NUM = { 1: "THUMB", 2: "INDEX", 3: "MIDDLE", 4: "RING", 5: "PINKY" };

const KNOWN_INSTRUMENTS = new Set([
  "piano", "violin", "cello", "trumpet", "tuba", "music_box", "harpsichord", "shin_ep1", "shin_ep2", "shin_keys"
]);

/** MIDI のノート番号 → 英語音名（例: 60 → "C4"） */
function noteNameOfMidi(midi) {
  return `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
}

/** Base64 / ArrayBuffer / Uint8Array を Uint8Array に統一する */
function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (typeof input === "string") {
    const bin = atob(input);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  throw new Error("未対応の MIDI 入力形式です");
}

function readU16(bytes, pos) {
  return (bytes[pos] << 8) | bytes[pos + 1];
}

function readU32(bytes, pos) {
  return ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
}

function readAscii(bytes, pos, len) {
  let s = "";
  for (let i = 0; i < len; i++) s += String.fromCharCode(bytes[pos + i]);
  return s;
}

function readVlq(bytes, pos) {
  let val = 0;
  while (pos < bytes.length) {
    const b = bytes[pos++];
    val = (val << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) break;
  }
  return [val, pos];
}

function decodeText(bytes) {
  try {
    return new TextDecoder("utf-8").decode(bytes).trim();
  } catch {
    return readAscii(bytes, 0, bytes.length).trim();
  }
}

/** トラック名（例: "melody:violin"）や GM 音色番号からアプリの楽器名を決める */
function resolveInstrument(trackName, program) {
  if (trackName) {
    const m = /[:(\s]([a-z0-9_]+)\s*\)?$/i.exec(trackName.trim());
    if (m && KNOWN_INSTRUMENTS.has(m[1].toLowerCase())) {
      return m[1].toLowerCase();
    }
  }
  if (program === null || program === undefined) return "piano";
  if (program <= 3) return "piano";
  if (program <= 5) return "shin_ep1";
  if (program === 6) return "harpsichord";
  if (program >= 8 && program <= 15) return "music_box";
  if (program >= 40 && program <= 41) return "violin";
  if (program >= 42 && program <= 43) return "cello";
  if (program >= 56 && program <= 57) return "trumpet";
  if (program === 58) return "tuba";
  return "piano";
}

/** 8分音符単位の時刻・長さを 32分音符グリッド（0.25）へ丸める */
function snapEighth(val, step = 0.25) {
  return Math.round(val / step) * step;
}

/** テンポ変化（tempos: [{ onset, bpm }]）を考慮して、onsetA〜onsetB（8分音符単位）の秒数を算出する */
function secondsBetween(tempos, fallbackBpm, onsetA, onsetB) {
  if (onsetB <= onsetA) return 0;
  if (!tempos.length) return (onsetB - onsetA) * (60 / fallbackBpm / 2);
  let total = 0;
  let cur = onsetA;
  let curBpm = fallbackBpm;
  for (const t of tempos) {
    if (t.onset <= onsetA) {
      curBpm = t.bpm;
      continue;
    }
    if (t.onset >= onsetB) break;
    total += (t.onset - cur) * (60 / curBpm / 2);
    cur = t.onset;
    curBpm = t.bpm;
  }
  total += (onsetB - cur) * (60 / curBpm / 2);
  return total;
}

/**
 * 動的計画法（DP）でメロディ列の自然な指番号（1〜5）を推察する
 */
function inferFingerings(notes) {
  const n = notes.length;
  if (n === 0) return [];
  // 曲全体でよく使う音域の中央を求め、指3（中指）の基準にする
  const sorted = [...notes].map((x) => x.midi).sort((a, b) => a - b);
  const centerMidi = sorted[Math.floor(sorted.length / 2)];

  const dp = Array.from({ length: n }, () => Array(6).fill(Infinity));
  const prev = Array.from({ length: n }, () => Array(6).fill(1));

  for (let f = 1; f <= 5; f++) {
    const idealMidi = centerMidi + (f - 3) * 2;
    dp[0][f] = Math.abs(notes[0].midi - idealMidi) * 0.4;
  }

  for (let i = 1; i < n; i++) {
    const pMidi = notes[i - 1].midi;
    const cMidi = notes[i].midi;
    const dPitch = cMidi - pMidi;
    const gap = Math.max(0, notes[i].onset - notes[i - 1].onset);
    const relax = gap >= 4 ? 0.35 : 1;

    for (let cf = 1; cf <= 5; cf++) {
      const centerBias = Math.abs(cMidi - (centerMidi + (cf - 3) * 2)) * 0.08;
      for (let pf = 1; pf <= 5; pf++) {
        const df = cf - pf;
        let cost = 0;

        if (dPitch === 0) {
          cost = df === 0 ? 0 : 4;
        } else if (dPitch > 0) {
          if (df > 0) {
            const idealSpan = Math.max(1, Math.min(4, Math.round(dPitch / 2)));
            cost = Math.abs(df - idealSpan) * 1.5;
          } else if (pf >= 2 && cf === 1 && dPitch <= 5) {
            // 親指くぐり
            cost = 4.5;
          } else {
            cost = 30 + Math.abs(df) * 4;
          }
        } else {
          const absP = -dPitch;
          if (df < 0) {
            const idealSpan = Math.max(1, Math.min(4, Math.round(absP / 2)));
            cost = Math.abs(-df - idealSpan) * 1.5;
          } else if (pf === 1 && cf >= 2 && cf <= 4 && absP <= 5) {
            // 指またぎ
            cost = 4.5;
          } else {
            cost = 30 + Math.abs(df) * 4;
          }
        }

        const total = dp[i - 1][pf] + cost * relax + centerBias;
        if (total < dp[i][cf]) {
          dp[i][cf] = total;
          prev[i][cf] = pf;
        }
      }
    }
  }

  let bestF = 1;
  for (let f = 2; f <= 5; f++) {
    if (dp[n - 1][f] < dp[n - 1][bestF]) bestF = f;
  }

  const res = Array(n);
  let cur = bestF;
  for (let i = n - 1; i >= 0; i--) {
    res[i] = cur;
    cur = prev[i][cur];
  }
  return res;
}

/**
 * Standard MIDI File (.mid) を解析し、アプリの曲データ形式に変換する
 */
export function parseMidiMelody(midiInput, opt = {}) {
  const bytes = toBytes(midiInput);
  if (readAscii(bytes, 0, 4) !== "MThd") {
    throw new Error("有効な MIDI ファイルではありません（MThd ヘッダがありません）");
  }
  const hdrLen = readU32(bytes, 4);
  const ntrks = readU16(bytes, 10);
  const ppqn = readU16(bytes, 12);
  const perEighth = ppqn / 2;

  let pos = 8 + hdrLen;
  let bpm = null;
  const tempoEvents = [];
  let meter = { barEighths: 8, beatEighths: 2, firstBarStart: 0 };
  let title = opt.title || "";
  const tracks = [];

  for (let t = 0; t < ntrks && pos < bytes.length; t++) {
    if (readAscii(bytes, pos, 4) !== "MTrk") break;
    const tlen = readU32(bytes, pos + 4);
    pos += 8;
    const end = pos + tlen;

    let tick = 0;
    let runningStatus = 0;
    let trackName = "";
    let program = null;
    const active = new Map();
    const rawNotes = [];

    while (pos < end) {
      let dt;
      [dt, pos] = readVlq(bytes, pos);
      tick += dt;

      let status = bytes[pos];
      if (status < 0x80) {
        status = runningStatus;
      } else {
        pos++;
      }

      if (status === 0xff) {
        const metaType = bytes[pos++];
        let mlen;
        [mlen, pos] = readVlq(bytes, pos);
        const mdata = bytes.subarray(pos, pos + mlen);
        pos += mlen;

        if (metaType === 0x03) {
          const name = decodeText(mdata);
          if (!trackName) trackName = name;
          if (t === 0 && !title && name && name.toLowerCase() !== "untitled") title = name;
        } else if (metaType === 0x51 && mlen === 3) {
          const us = (mdata[0] << 16) | (mdata[1] << 8) | mdata[2];
          if (us > 0) {
            const eventBpm = 60000000 / us;
            if (bpm === null) bpm = Math.round(eventBpm);
            tempoEvents.push({ onset: tick / perEighth, bpm: eventBpm });
          }
        } else if (metaType === 0x58 && mlen >= 2) {
          const beats = mdata[0];
          const beatType = 1 << mdata[1];
          meter = { barEighths: (beats * 8) / beatType, beatEighths: 8 / beatType, firstBarStart: 0 };
        }
      } else if (status === 0xf0 || status === 0xf7) {
        let slen;
        [slen, pos] = readVlq(bytes, pos);
        pos += slen;
      } else {
        runningStatus = status;
        const cmd = status & 0xf0;
        const ch = status & 0x0f;
        if (cmd === 0xc0) {
          program = bytes[pos++];
        } else if (cmd === 0xd0) {
          pos++;
        } else {
          const d1 = bytes[pos++];
          const d2 = bytes[pos++];
          // GM ドラムチャンネル（ch 9）は音程楽器として鳴らさないため除外する
          if (ch === 9) continue;
          const key = `${ch}:${d1}`;
          if (cmd === 0x90 && d2 > 0) {
            active.set(key, tick);
          } else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) {
            const startTick = active.get(key);
            if (startTick !== undefined) {
              active.delete(key);
              rawNotes.push({
                onset: snapEighth(startTick / perEighth),
                dur: Math.max(0.25, snapEighth((tick - startTick) / perEighth)),
                midi: d1
              });
            }
          }
        }
      }
    }
    pos = end;

    if (rawNotes.length > 0) {
      rawNotes.sort((a, b) => a.onset - b.onset || b.midi - a.midi);
      tracks.push({ name: trackName, program, notes: rawNotes });
    }
  }

  if (tracks.length === 0) {
    throw new Error("MIDI ファイルに音符が含まれていません");
  }

  tempoEvents.sort((a, b) => a.onset - b.onset);
  const baseBpm = bpm || 90;
  const barLen = meter.barEighths || 8;

  // 先頭の無音区間を詰めて 0 始まりにし、弱起（アウフタクト）があれば小節線位置を合わせる
  const minOnset = Math.min(...tracks.map((tr) => tr.notes[0]?.onset ?? Infinity));
  if (Number.isFinite(minOnset) && minOnset > 0) {
    const pickupOffset = minOnset % barLen;
    if (pickupOffset > 0) {
      meter = { ...meter, firstBarStart: (barLen - pickupOffset) % barLen };
    }
    for (const tr of tracks) {
      for (const ev of tr.notes) ev.onset -= minOnset;
    }
    for (const t of tempoEvents) {
      t.onset = Math.max(0, t.onset - minOnset);
    }
  }

  // トラックの役割を先頭接頭辞（main_melody: / melody: / accompaniment:）で厳密に分類する
  // - main_melody: ノーツ表示・歌詞・ユーザー演奏（無ければ互換のため melody: → 先頭トラック）
  // - melody: main_melody が別にある場合は、ノーツ非表示・歌詞なし・自動再生のみ
  // - accompaniment（および上記接頭辞が付かない全トラック）: ノーツ非表示・歌詞なし・自動再生のみ
  const isMainMelodyPrefix = (name) => /^main_melody(:|$)/i.test((name || "").trim());
  const isMelodyPrefix = (name) => /^melody(:|$)/i.test((name || "").trim());
  let melodyIdx = tracks.findIndex((tr) => isMainMelodyPrefix(tr.name));
  if (melodyIdx < 0) melodyIdx = tracks.findIndex((tr) => isMelodyPrefix(tr.name));
  if (melodyIdx < 0) melodyIdx = 0;
  const melodyTrack = tracks[melodyIdx];
  const subMelodyTracks = [];
  const accompanimentTracks = [];
  tracks.forEach((tr, idx) => {
    if (idx === melodyIdx) return;
    if (isMelodyPrefix(tr.name)) {
      subMelodyTracks.push(tr);
    } else {
      accompanimentTracks.push(tr);
    }
  });
  // 自動再生対象のトラック一覧（melody と accompaniment を明示的に分けた上で統合）
  const autoPlayTracks = [...subMelodyTracks, ...accompanimentTracks];

  // メロディに和音がある場合は一番上の音（トップノート）を打鍵音とし、下の音は伴奏へ回す
  const melodyEvents = [];
  const melodyHarmonyEvents = [];
  for (const ev of melodyTrack.notes) {
    const prev = melodyEvents[melodyEvents.length - 1];
    if (prev && Math.abs(ev.onset - prev.onset) < 0.125) {
      if (ev.midi > prev.midi) {
        melodyHarmonyEvents.push(prev);
        melodyEvents[melodyEvents.length - 1] = { ...ev };
      } else {
        melodyHarmonyEvents.push(ev);
      }
      continue;
    }
    melodyEvents.push({ ...ev });
  }

  const fingers = inferFingerings(melodyEvents);
  const notes = melodyEvents.map((ev, i) => {
    const next = melodyEvents[i + 1];
    const ioi = next ? Math.max(0.25, next.onset - ev.onset) : ev.dur;
    const fingerNum = fingers[i];
    const measure = meter.firstBarStart > 0
      ? (ev.onset < meter.firstBarStart ? 1 : Math.floor((ev.onset - meter.firstBarStart) / barLen) + 2)
      : Math.floor(ev.onset / barLen) + 1;
    return {
      step: i + 1,
      phrase: 1,
      section: null,
      measure,
      fingerNum,
      fingerKey: FINGER_KEY_BY_NUM[fingerNum],
      note: NOTE_JP[ev.midi % 12],
      rightNote: noteNameOfMidi(ev.midi),
      freq: freqOfMidi(ev.midi),
      octaveShift: 0,
      autoLeftNote: null,
      onset: ev.onset,
      ioi,
      dur: ev.dur,
      durSec: secondsBetween(tempoEvents, baseBpm, ev.onset, ev.onset + ev.dur)
    };
  });

  // 自動再生イベント（melody・accompaniment トラック＋メインメロディ内の和音）を、前奏と各打鍵の伴奏へ分ける
  const accEvents = [
    ...autoPlayTracks.flatMap((tr) => {
      const inst = resolveInstrument(tr.name, tr.program);
      return tr.notes.map((ev) => ({ ...ev, inst }));
    }),
    ...melodyHarmonyEvents.map((ev) => ({ ...ev, inst: null }))
  ]
    .map((ev) => ({ start: ev.onset, dur: ev.dur, note: noteNameOfMidi(ev.midi), midi: ev.midi, inst: ev.inst }))
    .sort((a, b) => a.start - b.start);

  // lyrics.json の intro（start_tick / end_tick / has_intro）があればそれを優先し、
  // 無ければ従来の自前生成（最初の main_melody 音より前の自動再生イベント）を使う
  const firstMelodyOnset = notes.length > 0 ? notes[0].onset : 0;
  const shiftOnset = Number.isFinite(minOnset) && minOnset > 0 ? minOnset : 0;
  const jsonIntro = opt && opt.intro && typeof opt.intro === "object" ? opt.intro : null;
  let hasIntroRange = false;
  let introStartOnset = 0;
  let introEndOnset = firstMelodyOnset;

  if (jsonIntro) {
    const startTick = Number(jsonIntro.start_tick);
    const endTick = Number(jsonIntro.end_tick);
    if (jsonIntro.has_intro === false) {
      hasIntroRange = false;
      introStartOnset = 0;
      introEndOnset = 0;
    } else if (Number.isFinite(startTick) && Number.isFinite(endTick) && endTick > startTick) {
      introStartOnset = Math.max(0, snapEighth(startTick / perEighth) - shiftOnset);
      introEndOnset = Math.max(introStartOnset, snapEighth(endTick / perEighth) - shiftOnset);
      hasIntroRange = introEndOnset > introStartOnset;
    } else {
      hasIntroRange = firstMelodyOnset > 0;
    }
  } else {
    hasIntroRange = firstMelodyOnset > 0;
  }

  const intro = [];
  const introDuration = hasIntroRange ? (introEndOnset - introStartOnset) : 0;
  const introDurationSec = hasIntroRange
    ? secondsBetween(tempoEvents, baseBpm, introStartOnset, introEndOnset)
    : 0;

  if (accEvents.length > 0) {
    let j = 0;
    while (j < accEvents.length && accEvents[j].start < (hasIntroRange ? introEndOnset : firstMelodyOnset)) {
      const e = accEvents[j++];
      if (hasIntroRange && e.start >= introStartOnset) {
        intro.push({
          note: e.note,
          midi: e.midi,
          inst: e.inst,
          offset: e.start - introStartOnset,
          dur: e.dur,
          offsetSec: e.start > introStartOnset ? secondsBetween(tempoEvents, baseBpm, introStartOnset, e.start) : 0,
          durSec: secondsBetween(tempoEvents, baseBpm, e.start, e.start + e.dur)
        });
      }
    }

    notes.forEach((n, i) => {
      const next = notes[i + 1];
      const from = n.onset;
      const to = next ? next.onset : Infinity;
      const list = [];
      while (j < accEvents.length && accEvents[j].start < to) {
        const e = accEvents[j++];
        if (e.start < from) continue;
        const offset = Math.max(0, e.start - n.onset);
        list.push({
          note: e.note,
          midi: e.midi,
          inst: e.inst,
          offset,
          dur: e.dur,
          offsetSec: e.start > n.onset ? secondsBetween(tempoEvents, baseBpm, n.onset, e.start) : 0,
          durSec: secondsBetween(tempoEvents, baseBpm, e.start, e.start + e.dur)
        });
      }
      n.accomp = list;
    });
  }

  const melodyInst = resolveInstrument(melodyTrack.name, melodyTrack.program);
  const primaryAccompTrack = accompanimentTracks[0] || subMelodyTracks[0] || null;
  const accompInst = primaryAccompTrack ? resolveInstrument(primaryAccompTrack.name, primaryAccompTrack.program) : "piano";
  const lastMeasure = notes.length > 0 ? notes[notes.length - 1].measure : 1;

  return {
    title,
    notes,
    intro,
    introDuration,
    introDurationSec,
    sections: [],
    measures: [1, lastMeasure],
    bpm: baseBpm,
    meter,
    instruments: { melody: [melodyInst], chord: accompInst },
    trackRoles: {
      mainMelody: melodyTrack.name,
      melody: subMelodyTracks.map((tr) => tr.name),
      accompaniment: accompanimentTracks.map((tr) => tr.name)
    }
  };
}
