---
name: song-data-sync
description: >-
  MIDIファイルと歌詞JSONの追加・更新・検証を行うスキル。
  Claudeなど外部で作成された曲データ（songs/*.mid, songs/lyrics/*.json）を取り込むとき、
  トラック構成や歌詞・前奏（intro）の整合性を確認するときに使用する。
---

# 曲データ整合・更新スキル（song-data-sync）

外部（Claude など）で作成された MIDI と歌詞 JSON を Piarno_cl に取り込む際、仕様のズレや歌詞の1音ズレを防ぐための手順書。

## 仕様の前提（契約）

### 1. トラックの役割
`midi-song.js` の `parseMidiMelody()` は以下の役割でトラックを分類する。

| トラック名 | ノーツ表示 | 歌詞 | 再生 |
|---|---|---|---|
| `main_melody` | 出す | `notes[n].syllable` | 自動再生なし（ユーザー演奏） |
| `melody`（`main_melody` が別にある場合） | 出さない | なし | 自動再生 |
| `accompaniment`（およびその他トラック） | 出さない | なし | 自動再生 |

- `main_melody` が存在しない旧曲（例: `entertainer.mid`）のみ、互換のため `melody` を主メロディとして扱う。
- `main_melody` 内に同時発音（和音）があると、トップノートだけを残して下の音を自動再生へ回すため、**音数が減り歌詞がズレる**。`main_melody` は単音前提であること。

### 2. 歌詞 JSON の仕様
- `language === "ja"` の曲のみ歌詞を表示する（英語歌詞は非表示のまま維持）。
- `main_melody` の `n` 番目の音（0始まり）に `notes[n].syllable` を割り当てる。
- `main_melody` の音数と `notes.length` は必ず一致させる。
- 前奏は `intro`（`{ has_intro, start_tick, end_tick }`）があればそれを優先使用する。無ければ「最初の `main_melody` 音より前の自動再生イベント」から自前生成する。

### 3. 曲ファイルの扱い
- 曲データ（MIDI / JSON）の中身は原則編集せず、受け取ったデータをそのまま配置する。
- 現在は `songs/<曲id>.mid` と `songs/lyrics/<曲id>.json` の構成（`main.js` の `MIDI_SONGS` に登録）。
- 歌詞 JSON の新バージョンを受け取った際は、上書き対象のファイルと `version`・差分音数を必ず確認してから置き換える。

## 手順

1. 受け取った MIDI / JSON を `songs/`・`songs/lyrics/` に配置し、新規曲であれば `main.js` の `MIDI_SONGS`（および必要な曲一覧 UI）に追加する。日本語曲は `lyricsJson` として渡す。
2. 検証スクリプト [verify-songs.mjs](./scripts/verify-songs.mjs) を実行して、全曲の整合性を確認する:
   ```bash
   node .agents/skills/song-data-sync/scripts/verify-songs.mjs
   ```
3. チェック項目をすべて満たしていることを確認する:
   - 日本語曲すべてで `main_melody` の音数 === `lyrics.json` の `notes.length`
   - `trackRoles` で `mainMelody` / `melody` / `accompaniment` が意図どおりに分離されている
   - `main_melody` 内に和音（同時発音）による音数削減が起きていない
   - `json.intro` がある曲は `start_tick` / `end_tick` / `has_intro` が妥当な範囲で、`intro` あり／なしの差分に意図しないズレがない
   - 終了コードが `0` である
4. エラーや不一致が出た場合は、曲データを勝手に書き換えず、どの曲のどの音・どの項目がズレているかを報告して判断を仰ぐ。
5. 問題なければ `npm run build` を実行してビルド成功を確認する。
