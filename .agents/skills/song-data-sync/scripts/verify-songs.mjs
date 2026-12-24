#!/usr/bin/env node
/**
 * 曲データ（MIDI + 歌詞JSON）整合検証スクリプト
 *
 * - 日本語曲の main_melody 音数と lyrics.json の notes 数の一致を確認する
 * - trackRoles（main_melody / melody / accompaniment）の分離結果を表示する
 * - intro 指定がある曲は、JSON の intro 有無による前奏長の差分を確認する
 * - 不一致がある場合は終了コード 1 を返す
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseMidiMelody } from "../../../../midi-song.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SONGS_DIR = path.join(ROOT, "songs");
const LYRICS_DIR = path.join(SONGS_DIR, "lyrics");

// main.js の MIDI_SONGS でファイル名が ID と異なる曲のみ別名定義
const FILE_ALIAS = {
  happy_birthday: "happybirthday",
  happy_birthday_piano: "happybirthday",
  the_entertainer: "entertainer"
};

function readRawMainMelodyCount(midiBytes) {
  const readU16 = (p) => (midiBytes[p] << 8) | midiBytes[p + 1];
  const readU32 = (p) => ((midiBytes[p] << 24) | (midiBytes[p + 1] << 16) | (midiBytes[p + 2] << 8) | midiBytes[p + 3]) >>> 0;
  const readVlq = (p) => {
    let v = 0;
    while (p < midiBytes.length) {
      const b = midiBytes[p++];
      v = (v << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return [v, p];
  };
  const ntrks = readU16(10);
  let pos = 8 + readU32(4);
  for (let t = 0; t < ntrks && pos < midiBytes.length; t++) {
    const tlen = readU32(pos + 4);
    pos += 8;
    const end = pos + tlen;
    let rs = 0;
    let name = "";
    let count = 0;
    while (pos < end) {
      let dt;
      [dt, pos] = readVlq(pos);
      let st = midiBytes[pos];
      if (st < 0x80) st = rs;
      else pos++;
      if (st === 0xff) {
        const mt = midiBytes[pos++];
        let ml;
        [ml, pos] = readVlq(pos);
        if (mt === 0x03 && !name) {
          name = Buffer.from(midiBytes.subarray(pos, pos + ml)).toString("utf8").trim();
        }
        pos += ml;
      } else if (st === 0xf0 || st === 0xf7) {
        let sl;
        [sl, pos] = readVlq(pos);
        pos += sl;
      } else {
        rs = st;
        const cmd = st & 0xf0;
        if (cmd === 0xc0 || cmd === 0xd0) pos += 1;
        else {
          pos += 1;
          const vel = midiBytes[pos++];
          if (cmd === 0x90 && vel > 0) count++;
        }
      }
    }
    pos = end;
    if (/^main_melody(:|$)/i.test(name.trim())) return count;
  }
  return null;
}

const midiFiles = fs.readdirSync(SONGS_DIR).filter((f) => f.endsWith(".mid")).sort();
let hasError = false;

for (const file of midiFiles) {
  const id = file.replace(/\.mid$/, "");
  const midiPath = path.join(SONGS_DIR, file);
  const lyricsPath = path.join(LYRICS_DIR, `${id}.json`);
  const bytes = new Uint8Array(fs.readFileSync(midiPath));
  const hasJson = fs.existsSync(lyricsPath);
  const json = hasJson ? JSON.parse(fs.readFileSync(lyricsPath, "utf8")) : null;

  const score = parseMidiMelody(bytes, { title: id, intro: json?.intro || null });
  const rawMainCount = readRawMainMelodyCount(bytes);
  const issues = [];

  // main_melody 内に和音（同時発音）があるとトップノートのみ残り歌詞ズレの原因になる
  if (rawMainCount !== null && rawMainCount !== score.notes.length) {
    issues.push(`main_melody音数削減(${rawMainCount}->${score.notes.length}: 和音混入の疑い)`);
  }

  // 日本語歌詞 JSON の音数一致・必須キー確認
  if (json && json.language === "ja") {
    const jCount = Array.isArray(json.notes) ? json.notes.length : -1;
    if (jCount !== score.notes.length) {
      issues.push(`歌詞数不一致(midi=${score.notes.length}, json=${jCount})`);
    }
    if (json.notes && json.notes.some((n) => typeof n.syllable !== "string")) {
      issues.push("notes[].syllableが文字列でない要素あり");
    }
  }

  // intro の妥当性とフォールバック比較（警告として表示）
  const warnings = [];
  if (json && json.intro) {
    const sFallback = parseMidiMelody(bytes, { title: id });
    if (score.introDuration !== sFallback.introDuration || score.intro.length !== sFallback.intro.length) {
      warnings.push(
        `intro差分(json:${score.introDuration.toFixed(2)}/${score.intro.length} vs auto:${sFallback.introDuration.toFixed(2)}/${sFallback.intro.length})`
      );
    }
  }

  // 旧互換曲（entertainer）以外は main_melody 接頭辞の存在を想定
  if (!/^main_melody(:|$)/i.test((score.trackRoles.mainMelody || "").trim()) && !Object.values(FILE_ALIAS).includes(id)) {
    warnings.push(`main_melody無し(${score.trackRoles.mainMelody}を主メロディとしてフォールバック)`);
  }

  const tag = issues.length ? "ERROR" : warnings.length ? "WARN " : "OK   ";
  if (issues.length) hasError = true;

  const langLabel = json ? json.language || "?" : "-";
  console.log(
    `[${tag}] ${id.padEnd(16)} lang=${langLabel.padEnd(2)} notes=${String(score.notes.length).padStart(3)} ` +
    `intro=${String(score.intro.length).padStart(2)}(${score.introDuration.toFixed(1).padStart(4)}) ` +
    `roles={main:${score.trackRoles.mainMelody}, mel:${score.trackRoles.melody.length}, acc:${score.trackRoles.accompaniment.length}}`
  );
  if (issues.length) console.log(`        ERROR: ${issues.join(" / ")}`);
  if (warnings.length) console.log(`        WARN:  ${warnings.join(" / ")}`);
}

if (hasError) {
  console.error("\n曲データの検証で不一致が見つかりました。");
  process.exit(1);
}
console.log("\n全曲の整合チェックを通過しました。");

