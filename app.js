const mediaPipe = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-audio@0.10.35';
const modelUrl = 'https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/1/yamnet.tflite';
const babyCryClassIndex = 20;
const voiceNames = { papa: 'パパ', mama: 'ママ' };
const voices = document.querySelector('#voices');
const voiceMessage = document.querySelector('#voice-message');
const monitorButton = document.querySelector('#monitor-button');
const status = document.querySelector('#status');
const detail = document.querySelector('#detail');
const lastPlay = document.querySelector('#last-play');
const clips = new Map();
const waitingForVoice = 'パパかママの声を登録すると、見守りを開始できます。';

let database;
let selected;
let voiceBusy = false;
let recording;
let starting = false;
let monitor;
let classifierPromise;
let audioContext;
let player;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('sobani-iru', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('voices');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function storedVoice(key, action, value) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('voices', action === 'get' ? 'readonly' : 'readwrite');
    const store = transaction.objectStore('voices');
    const request = action === 'put' ? store.put(value, key) : store[action](key);
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error);
  });
}

function render() {
  if (!clips.has(selected)) selected = clips.keys().next().value;
  voices.disabled = !database;
  for (const row of voices.querySelectorAll('.voice')) {
    const key = row.dataset.voice;
    const available = clips.has(key);
    const capturing = recording?.key === key;
    const locked = voiceBusy || Boolean(recording || monitor || starting);
    row.querySelector('[type="radio"]').checked = selected === key;
    row.querySelector('[type="radio"]').disabled = !available || locked;
    row.querySelector('.voice-state').textContent = capturing ? '録音中' : available ? '登録済み' : '未登録';
    const record = row.querySelector('[data-action="record"]');
    record.textContent = capturing ? '録音を停止' : available ? '録り直す' : '録音';
    record.disabled = (locked && !capturing) || (capturing && recording.recorder.state !== 'recording');
    row.querySelector('[data-action="import"]').disabled = locked;
    row.querySelector('[type="file"]').disabled = locked;
    const play = row.querySelector('[data-action="play"]');
    play.textContent = player?.key === key ? '停止' : '試聴';
    play.disabled = !available || locked;
    row.querySelector('[data-action="delete"]').disabled = !available || locked;
  }
  monitorButton.disabled = starting || voiceBusy || Boolean(recording) || (!monitor && !selected);
  monitorButton.textContent = monitor ? '見守りを停止' : starting ? '準備中…' : '見守りを開始';
  document.querySelector('.monitor').classList.toggle('active', Boolean(monitor));
}

function setMonitorStatus(title, message) {
  status.textContent = title;
  detail.textContent = message;
}

async function microphone(audio = { channelCount: 1, echoCancellation: true }) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('マイクを使うには、HTTPS または localhost でアプリを開いてください。');
  }
  return navigator.mediaDevices.getUserMedia({ audio });
}

function messageFor(error, fallback) {
  if (error.name === 'NotAllowedError') return 'ブラウザの設定でマイクへのアクセスを許可してください。';
  if (error.name === 'NotFoundError') return 'マイクが見つかりません。端末の接続を確認してください。';
  if (!navigator.mediaDevices?.getUserMedia) return 'マイクを使うには、HTTPS または localhost でアプリを開いてください。';
  return fallback;
}

async function startRecording(key) {
  stopPlayer();
  voiceBusy = true;
  voiceMessage.textContent = 'マイクを準備しています。';
  render();
  let stream;
  try {
    if (typeof MediaRecorder === 'undefined') throw new Error('MediaRecorder unavailable');
    stream = await microphone();
    const recorder = new MediaRecorder(stream);
    const chunks = [];
    recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
    const session = { key, recorder, stream, timer: undefined, failed: false };
    recorder.onstop = () => finishRecording(session, chunks);
    recorder.onerror = () => { session.failed = true; finishRecording(session, chunks); };
    recorder.start();
    recording = session;
    session.timer = setTimeout(stopRecording, 60_000);
    voiceMessage.textContent = `${voiceNames[key]}の声を録音しています。`;
  } catch (error) {
    stream?.getTracks().forEach(track => track.stop());
    voiceMessage.textContent = messageFor(error, '録音を開始できませんでした。マイク設定を確認して、もう一度お試しください。');
  } finally {
    voiceBusy = false;
    render();
  }
}

function stopRecording() {
  if (recording?.recorder.state !== 'recording') return;
  recording.recorder.stop();
  render();
}

async function finishRecording(session, chunks) {
  if (recording !== session) return;
  clearTimeout(session.timer);
  session.stream.getTracks().forEach(track => track.stop());
  recording = undefined;
  voiceBusy = true;
  render();
  try {
    if (session.failed || !chunks.length) throw new Error('Empty or failed recording');
    const clip = new Blob(chunks, { type: session.recorder.mimeType || chunks[0].type });
    await saveVoice(session.key, clip);
  } catch {
    voiceMessage.textContent = '録音を保存できませんでした。もう一度お試しください。';
  } finally {
    voiceBusy = false;
    render();
  }
}

async function saveVoice(key, clip) {
  await storedVoice(key, 'put', clip);
  clips.set(key, clip);
  selected ??= key;
  voiceMessage.textContent = `${voiceNames[key]}の声を保存しました。`;
  setMonitorStatus('停止中', '見守りを開始すると、マイクで泣き声を判定します。');
}

async function importVoice(key, file) {
  stopPlayer();
  voiceBusy = true;
  voiceMessage.textContent = '音声ファイルを確認しています。';
  render();
  try {
    audioContext ??= new AudioContext();
    await audioContext.decodeAudioData(await file.arrayBuffer());
  } catch {
    voiceMessage.textContent = 'この音声ファイルを再生できません。MP3、WAV、M4A などの音声ファイルをお試しください。';
    voiceBusy = false;
    render();
    return;
  }
  try {
    await saveVoice(key, file);
  } catch {
    voiceMessage.textContent = '音声ファイルを保存できませんでした。端末の空き容量を確認してお試しください。';
  } finally {
    voiceBusy = false;
    render();
  }
}

async function playerContext() {
  audioContext ??= new AudioContext();
  await audioContext.resume();
  return audioContext;
}

function stopPlayer() {
  if (!player) return;
  const current = player;
  player = undefined;
  current.source.stop();
  current.source.disconnect();
  render();
}

function playBuffer(context, key, buffer, onEnded = () => {}) {
  stopPlayer();
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  source.start();
  player = { key, source };
  source.onended = () => {
    if (player?.source !== source) return;
    player = undefined;
    source.disconnect();
    onEnded();
    render();
  };
  render();
}

async function preview(key) {
  if (player?.key === key) { stopPlayer(); return; }
  voiceBusy = true;
  render();
  try {
    const context = await playerContext();
    const buffer = await context.decodeAudioData(await clips.get(key).arrayBuffer());
    playBuffer(context, key, buffer);
  } catch {
    voiceMessage.textContent = '音声を再生できませんでした。もう一度登録してお試しください。';
  } finally {
    voiceBusy = false;
    render();
  }
}

async function removeRecording(key) {
  if (!window.confirm(`${voiceNames[key]}の音声を削除しますか？`)) return;
  stopPlayer();
  voiceBusy = true;
  render();
  try {
    await storedVoice(key, 'delete');
    clips.delete(key);
    voiceMessage.textContent = `${voiceNames[key]}の音声を削除しました。`;
    if (!clips.size) setMonitorStatus('停止中', waitingForVoice);
  } catch {
    voiceMessage.textContent = '音声を削除できませんでした。もう一度お試しください。';
  } finally {
    voiceBusy = false;
    render();
  }
}

function loadClassifier() {
  classifierPromise ??= (async () => {
    const { AudioClassifier, FilesetResolver } = await import(`${mediaPipe}/audio_bundle.mjs`);
    const files = await FilesetResolver.forAudioTasks(`${mediaPipe}/wasm`);
    return AudioClassifier.createFromOptions(files, { baseOptions: { modelAssetPath: modelUrl } });
  })().catch(error => {
    classifierPromise = undefined;
    throw error;
  });
  return classifierPromise;
}

async function startMonitoring() {
  stopPlayer();
  starting = true;
  setMonitorStatus('準備中', 'マイクの許可と泣き声判定モデルの読み込みを待っています。');
  render();
  const key = selected;
  let stream;
  let input;
  let worklet;
  let microphoneReady = false;
  try {
    // Resume from the click so delayed playback can use the same audio context.
    const [context, mic] = await Promise.allSettled([
      playerContext(),
      microphone({ channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false }),
    ]);
    if (mic.status === 'fulfilled') stream = mic.value;
    if (mic.status === 'rejected') throw mic.reason;
    if (context.status === 'rejected') throw context.reason;
    microphoneReady = true;
    const audio = context.value;
    const [classifier, buffer] = await Promise.all([
      loadClassifier(),
      clips.get(key).arrayBuffer().then(data => audio.decodeAudioData(data)),
      audio.audioWorklet.addModule('./pcm-worklet.js'),
    ]);
    const track = stream.getAudioTracks()[0];
    if (track.readyState !== 'live') throw new Error('Microphone disconnected');
    input = audio.createMediaStreamSource(stream);
    worklet = new AudioWorkletNode(audio, 'cry-window');
    const session = { stream, input, worklet, key, buffer, classifier, audio, hits: 0, resumeAt: 0 };
    worklet.port.onmessage = ({ data }) => processWindow(session, data);
    track.onended = () => { if (monitor === session) stopMonitoring('マイクの接続が切れました。'); };
    input.connect(worklet);
    worklet.connect(audio.destination);
    monitor = session;
    showListening();
    holdScreen(session);
  } catch (error) {
    stream?.getTracks().forEach(track => track.stop());
    input?.disconnect();
    worklet?.disconnect();
    worklet?.port.close();
    const fallback = microphoneReady ? '音声の試聴とネット接続を確認して、もう一度お試しください。' : 'マイクや音声出力の設定を確認してください。';
    setMonitorStatus('開始できませんでした', messageFor(error, fallback));
  } finally {
    starting = false;
    render();
  }
}

function showListening() {
  setMonitorStatus('見守り中', '赤ちゃんの泣き声を待っています。');
}

function processWindow(session, samples) {
  if (monitor !== session || player || performance.now() < session.resumeAt) return;
  try {
    const [result] = session.classifier.classify(samples, session.audio.sampleRate);
    const category = result?.classifications[0]?.categories.find(item => item.index === babyCryClassIndex);
    const score = category?.score ?? 0;
    session.hits = score >= 0.35 ? session.hits + 1 : 0;
    if (session.hits < 2 && score < 0.7) return;
    session.hits = 0;
    playBuffer(session.audio, session.key, session.buffer, () => {
      session.resumeAt = performance.now() + 8000;
      if (monitor === session) showListening();
    });
    setMonitorStatus('泣き声を検知', `${voiceNames[session.key]}の声を再生しています。`);
    lastPlay.textContent = `最後の自動再生 ${new Date().toLocaleTimeString('ja-JP')}`;
  } catch {
    stopMonitoring('泣き声の判定に失敗しました。もう一度開始してください。');
  }
}

async function holdScreen(session) {
  if (!navigator.wakeLock || document.hidden || session.requestingLock || (session.lock && !session.lock.released)) return;
  session.requestingLock = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (monitor === session) session.lock = lock;
    else await lock.release();
  } catch {
    // Wake lock is optional. Monitoring can run while the screen stays awake.
  } finally {
    session.requestingLock = false;
  }
}

function stopMonitoring(message = 'マイクを停止しました。') {
  const session = monitor;
  if (!session) return;
  monitor = undefined;
  session.worklet.port.close();
  session.input.disconnect();
  session.worklet.disconnect();
  session.stream.getTracks().forEach(track => track.stop());
  session.lock?.release().catch(() => {});
  stopPlayer();
  setMonitorStatus('停止中', message);
  render();
}

voices.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || button.disabled) return;
  const key = button.closest('.voice').dataset.voice;
  if (button.dataset.action === 'record') {
    if (recording) stopRecording();
    else startRecording(key);
  }
  if (button.dataset.action === 'import') button.closest('.voice').querySelector('[type="file"]').click();
  if (button.dataset.action === 'play') preview(key);
  if (button.dataset.action === 'delete') removeRecording(key);
});
voices.addEventListener('change', ({ target }) => {
  if (target.type === 'radio') selected = target.value;
  if (target.type === 'file') {
    const [file] = target.files;
    target.value = '';
    if (file && !voiceBusy && !recording && !monitor && !starting) {
      importVoice(target.closest('.voice').dataset.voice, file);
    }
  }
});
monitorButton.addEventListener('click', () => { if (monitor) stopMonitoring(); else startMonitoring(); });
document.addEventListener('visibilitychange', () => {
  if (monitor && !document.hidden) {
    holdScreen(monitor);
    if (monitor.audio.state !== 'running') stopMonitoring('ブラウザが音声処理を中断しました。もう一度開始してください。');
  }
});
window.addEventListener('pagehide', () => { stopMonitoring(); stopRecording(); stopPlayer(); });

try {
  database = await openDatabase();
  for (const key of Object.keys(voiceNames)) {
    const clip = await storedVoice(key, 'get');
    if (clip instanceof Blob && clip.size) clips.set(key, clip);
  }
  if (clips.size) setMonitorStatus('停止中', '見守りを開始すると、マイクで泣き声を判定します。');
} catch {
  database = undefined;
  voiceMessage.textContent = '音声を保存できる通常のブラウザウィンドウで開いてください。';
}
render();
