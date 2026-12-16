/**
 * データ収集モジュール（dataset-capture.js）
 *
 * 生カメラ映像の録画（MP4優先・WebMフォールバック）と同期して、
 * 全21ランドマーク・対象指・アプリ判定値・手動マーカー用 is_hit 列を含む CSV を記録する。
 * 停止時に動画ファイルと CSV ファイルを同一セッションIDでペア保存する。
 */

const CSV_HEADER = (() => {
  const cols = [
    "t_ms",
    "width",
    "height",
    "has_hand",
    "target_finger",
    "label_kind",
    "label_finger",
    "is_hit",
    "ry",
    "vel",
    "stroke",
    "app_hit"
  ];
  for (let i = 0; i < 21; i++) {
    cols.push(`lm${i}_x`, `lm${i}_y`);
  }
  return cols.join(",");
})();

const UPLOAD_ENDPOINT = "/api/upload-drive";

const state = {
  active: false,
  startedAtMs: 0,
  recorder: null,
  chunks: [],
  mimeType: "",
  ext: "mp4",
  rows: [],
  sessionId: "",
  labelKind: "play",
  uploadState: "idle", // "idle" | "uploading" | "done" | "error"
  uploadError: "",
  uploadResetTimer: null,
  onStatusChange: null
};

/**
 * MediaRecorder で利用可能な録画形式（MP4優先、非対応時はWebM）を選ぶ
 */
function pickRecorderMimeType() {
  if (typeof MediaRecorder === "undefined") {
    return { mimeType: "", ext: "mp4" };
  }
  const candidates = [
    { mimeType: "video/mp4;codecs=avc1.42E01E,mp4a.40.2", ext: "mp4" },
    { mimeType: "video/mp4;codecs=avc1", ext: "mp4" },
    { mimeType: "video/mp4", ext: "mp4" },
    { mimeType: "video/webm;codecs=vp9,opus", ext: "webm" },
    { mimeType: "video/webm;codecs=vp8,opus", ext: "webm" },
    { mimeType: "video/webm", ext: "webm" }
  ];
  if (typeof MediaRecorder.isTypeSupported === "function") {
    for (const c of candidates) {
      if (MediaRecorder.isTypeSupported(c.mimeType)) return c;
    }
  }
  return { mimeType: "", ext: "webm" };
}

/**
 * セッションID（YYYYMMDD_HHMMSS）を生成する
 */
function buildSessionId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Google ドライブ中継 API へ動画と CSV を送信する（失敗時はローカル保存せず破棄）
 */
async function uploadToGoogleDrive(baseName, videoBlob, csvBlob, ext, hasRows) {
  if (state.uploadResetTimer) {
    clearTimeout(state.uploadResetTimer);
    state.uploadResetTimer = null;
  }
  if (videoBlob.size === 0 && !hasRows) {
    state.uploadState = "idle";
    notifyStatus();
    return;
  }

  state.uploadState = "uploading";
  state.uploadError = "";
  notifyStatus();

  const formData = new FormData();
  if (videoBlob.size > 0) {
    formData.append("video", videoBlob, `${baseName}.${ext}`);
  }
  if (hasRows) {
    formData.append("csv", csvBlob, `${baseName}.csv`);
  }

  try {
    const res = await fetch(UPLOAD_ENDPOINT, {
      method: "POST",
      body: formData
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || !data || !data.ok) {
      throw new Error((data && data.error) || `HTTP ${res.status}`);
    }
    state.uploadState = "done";
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    console.warn("[dataset-capture] Google Drive 送信失敗（データは破棄）:", msg);
    state.uploadState = "error";
    state.uploadError = msg;
  }

  notifyStatus();
  state.uploadResetTimer = setTimeout(() => {
    state.uploadState = "idle";
    state.uploadError = "";
    state.uploadResetTimer = null;
    notifyStatus();
  }, state.uploadState === "done" ? 2800 : 5000);
}

/**
 * 現在データ収集の録画中かどうか
 */
export function isDatasetCapturing() {
  return state.active;
}

/**
 * 状態変更時のコールバックを登録する
 */
export function setDatasetCaptureListener(fn) {
  state.onStatusChange = fn;
}

function notifyStatus() {
  if (typeof state.onStatusChange === "function") {
    state.onStatusChange({
      active: state.active,
      frames: state.rows.length,
      ext: state.ext,
      sessionId: state.sessionId,
      uploadState: state.uploadState,
      uploadError: state.uploadError
    });
  }
}

/**
 * 生カメラストリームの録画と同期CSV記録を開始する
 * @param {MediaStream|null} stream カメラ映像の MediaStream
 * @param {object} [opt]
 * @param {string} [opt.labelKind="play"] CSVの label_kind
 * @returns {{ ok: boolean, reason?: string, ext?: string }}
 */
export function startDatasetCapture(stream, opt = {}) {
  if (state.active) return { ok: true, ext: state.ext };
  if (!stream || !stream.getVideoTracks || stream.getVideoTracks().length === 0) {
    return { ok: false, reason: "カメラ映像が起動していません" };
  }
  if (typeof MediaRecorder === "undefined") {
    return { ok: false, reason: "このブラウザは録画機能（MediaRecorder）に対応していません" };
  }

  const picked = pickRecorderMimeType();
  // カメラ映像のみ（または音声トラックがあれば含む）の専用ストリームで生映像を録画
  const recordStream = new MediaStream(stream.getVideoTracks());
  let recorder;
  try {
    recorder = picked.mimeType
      ? new MediaRecorder(recordStream, { mimeType: picked.mimeType, videoBitsPerSecond: 1500000 })
      : new MediaRecorder(recordStream, { videoBitsPerSecond: 1500000 });
  } catch {
    try {
      recorder = new MediaRecorder(recordStream);
    } catch (e) {
      return { ok: false, reason: `録画を開始できませんでした: ${e && e.message ? e.message : e}` };
    }
  }

  state.chunks = [];
  state.rows = [];
  state.mimeType = recorder.mimeType || picked.mimeType || "video/webm";
  state.ext = state.mimeType.includes("mp4") ? "mp4" : "webm";
  state.sessionId = buildSessionId();
  state.labelKind = opt.labelKind || "play";
  state.recorder = recorder;
  state.startedAtMs = performance.now();
  state.active = true;

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) state.chunks.push(ev.data);
  };
  recorder.onstop = () => {
    const baseName = `piarno_capture_${state.sessionId}`;
    const ext = state.ext;
    const hasRows = state.rows.length > 0;
    const videoBlob = new Blob(state.chunks, { type: state.mimeType });
    const csvText = `${CSV_HEADER}\n${state.rows.join("\n")}\n`;
    const csvBlob = new Blob([csvText], { type: "text/csv;charset=utf-8" });

    // メモリを即座に解放し、バックグラウンドで Google ドライブへ自動送信する
    state.chunks = [];
    state.rows = [];
    state.recorder = null;
    notifyStatus();

    uploadToGoogleDrive(baseName, videoBlob, csvBlob, ext, hasRows);
  };

  recorder.start(1000);
  notifyStatus();
  return { ok: true, ext: state.ext };
}

/**
 * 録画とCSV記録を停止し、動画・CSVファイルを保存する
 */
export function stopDatasetCapture() {
  if (!state.active) return;
  state.active = false;
  const recorder = state.recorder;
  if (recorder && recorder.state !== "inactive") {
    try {
      recorder.stop();
    } catch {
      state.recorder = null;
    }
  }
  notifyStatus();
}

/**
 * 1フレーム分のランドマーク・判定値を同期CSVへ追加する
 * @param {object} frame
 * @param {number} frame.now performance.now()
 * @param {number} frame.width Canvas幅
 * @param {number} frame.height Canvas高
 * @param {Array<{x:number,y:number}>|null} frame.landmarks 生の正規化21ランドマーク
 * @param {string} frame.targetFinger 対象指キー
 * @param {number} [frame.ry=0]
 * @param {number} [frame.vel=0]
 * @param {number} [frame.stroke=0]
 * @param {boolean} [frame.appHit=false]
 */
export function captureDatasetFrame(frame) {
  if (!state.active) return;
  const tMs = Math.max(0, frame.now - state.startedAtMs).toFixed(1);
  const hasHand = Array.isArray(frame.landmarks) && frame.landmarks.length >= 21;
  const ry = Number.isFinite(frame.ry) ? frame.ry.toFixed(5) : "0";
  const vel = Number.isFinite(frame.vel) ? frame.vel.toFixed(4) : "0";
  const stroke = Number.isFinite(frame.stroke) ? frame.stroke.toFixed(5) : "0";
  const appHit = frame.appHit ? "1" : "0";

  const cols = [
    tMs,
    Math.round(frame.width || 0),
    Math.round(frame.height || 0),
    hasHand ? "1" : "0",
    frame.targetFinger || "THUMB",
    state.labelKind,
    "ALL",
    "0", // is_hit: 録画を確認して手動で1を配置するための列
    ry,
    vel,
    stroke,
    appHit
  ];

  if (hasHand) {
    for (let i = 0; i < 21; i++) {
      const lm = frame.landmarks[i];
      cols.push(lm.x.toFixed(5), lm.y.toFixed(5));
    }
  } else {
    for (let i = 0; i < 42; i++) cols.push("");
  }

  state.rows.push(cols.join(","));
}

