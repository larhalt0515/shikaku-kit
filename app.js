const $ = (selector) => document.querySelector(selector);
const app = $('#app');
const routes = ['home', 'practice', 'mock', 'weakness', 'history', 'data'];
const routeNames = { home: 'ホーム', practice: '演習', mock: '模試', weakness: '弱点', history: '履歴', data: 'データ' };
let config;
let pack;
let db;
let route = 'home';
let practice = null;
let mock = null;
let mockResult = null;
let timerId = null;
let renderVersion = 0;
let serviceWorkerWarning = false;

function esc(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function openDatabase(name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore('answers', { keyPath: 'answerId' });
      database.createObjectStore('srs', { keyPath: 'problemId' });
      database.createObjectStore('mockSessions', { keyPath: 'id' });
      database.createObjectStore('settings', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function all(storeName) {
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName).objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function save(storeName, value) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, 'readwrite');
    transaction.objectStore(storeName).put(value);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('保存に失敗しました'));
  });
}


function writeBackupStores(backup) {
  return new Promise((resolve, reject) => {
    const names = ['answers', 'srs', 'mockSessions', 'settings'];
    const transaction = db.transaction(names, 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('復元に失敗しました'));
    try {
      for (const name of names) transaction.objectStore(name).clear();
      for (const item of backup.answers) transaction.objectStore('answers').put(item);
      for (const item of backup.srs) transaction.objectStore('srs').put(item);
      for (const item of backup.mockSessions) transaction.objectStore('mockSessions').put(item);
      transaction.objectStore('settings').put(backup.settings || { id: 'main', updatedAt: backup.exportedAt });
    } catch (error) {
      try { transaction.abort(); } catch {}
      reject(new Error(`バックアップの復元中に書き込めませんでした: ${error.message || error}`));
    }
  });
}

function validatePack(value) {
  if (!value || value.schemaVersion !== 1 || value.packId !== config.packId || !Number.isInteger(value.packVersion) || value.packVersion < 1 || !Array.isArray(value.questions) || !value.questions.length) {
    throw new Error('問題パックの基本情報が不正です。config.jsonとパックを確認してください。');
  }
  const ids = new Set();
  for (const q of value.questions) {
    if (!q || typeof q.id !== 'string' || !q.id.trim() || ids.has(q.id)) throw new Error(`問題IDが空または重複しています: ${q?.id || '(空)'}`);
    ids.add(q.id);
    if (typeof q.question !== 'string' || !q.question.trim() || typeof q.subject !== 'string' || !config.subjects.some((subject) => subject.id === q.subject)) throw new Error(`${q.id}: 問題文または分野が不正です`);
    if (!Array.isArray(q.choices) || q.choices.length < 2 || q.choices.some((choice) => !choice || typeof choice.id !== 'string' || !choice.id || typeof choice.text !== 'string' || !choice.text.trim())) throw new Error(`${q.id}: 選択肢はIDと文を持つ2件以上が必要です`);
    const choiceIds = q.choices.map((choice) => choice.id);
    if (new Set(choiceIds).size !== choiceIds.length || !choiceIds.includes(q.correctChoiceId)) throw new Error(`${q.id}: 選択肢IDが重複しているか、正解IDがありません`);
    if (typeof q.explanation !== 'string' || !q.explanation.trim()) throw new Error(`${q.id}: 解説がありません`);
  }
}

async function loadApp() {
  const configResponse = await fetch('./config.json');
  if (!configResponse.ok) throw new Error(`設定を読めません (${configResponse.status})`);
  config = await configResponse.json();
  if (!config.appId || !config.title || !config.packId || !Array.isArray(config.subjects) || !config.mockExam || !Number.isInteger(config.mockExam.questionCount) || config.mockExam.questionCount < 1 || !Number.isInteger(config.mockExam.durationMinutes) || config.mockExam.durationMinutes < 1) throw new Error('config.jsonの必須項目が不足しています');
  $('#app-title').textContent = config.title;
  document.title = config.title;
  const manifestResponse = await fetch(config.packManifest);
  if (!manifestResponse.ok) throw new Error(`問題パック一覧を読めません (${manifestResponse.status})`);
  const manifest = await manifestResponse.json();
  const entry = manifest.packs.find((item) => item.packId === config.packId);
  if (!entry || !Number.isInteger(entry.packVersion) || entry.packVersion < 1 || typeof entry.path !== 'string') {
    throw new Error(`packId=${config.packId} の登録がありません`);
  }
  const packResponse = await fetch(entry.path);
  if (!packResponse.ok) throw new Error(`問題パックを読めません (${packResponse.status})`);
  pack = await packResponse.json();
  validatePack(pack);
  if (pack.packVersion !== entry.packVersion) throw new Error('manifestと問題パックの版番号が一致しません');
  db = await openDatabase(`${config.appId}:${config.packId}`);
  route = routes.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'home';
  $('#backup-button').addEventListener('click', exportBackup);
  $('#restore-file').addEventListener('change', restoreFile);
  app.addEventListener('click', onClick);
  app.addEventListener('change', onChange);
  window.addEventListener('hashchange', () => {
    const next = location.hash.slice(1) || 'home';
    if (!routes.includes(next)) return;
    if (route === 'exam' && mock) {
      if (mock.finishing) { location.hash = route; return; }
      if (next !== 'exam' && !confirm('模試を終了して移動しますか。現在の回答は保存されません。')) { location.hash = route; return; }
      if (next !== 'exam') { clearInterval(timerId); mock = null; }
    }
    route = next;
    render();
  });
  if (location.protocol !== 'file:') {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch((error) => {
        console.warn('Service worker registration failed', error);
        serviceWorkerWarning = true;
        render();
      });
    } else {
      serviceWorkerWarning = true;
    }
  }
  render();
}

function nav() {
  return `<nav class="nav" aria-label="学習メニュー">${routes.map((key) => `<button class="button button-quiet" data-route="${key}" aria-current="${route === key ? 'page' : 'false'}">${routeNames[key]}</button>`).join('')}</nav>`;
}

function shell(content) {
  const warning = serviceWorkerWarning ? '<p class="notice error" role="status">オフライン利用の準備に失敗しました。オンラインで再読み込みしてください。</p>' : '';
  app.innerHTML = `${warning}${nav()}${content}`;
  app.focus({ preventScroll: true });
}

async function stateData() {
  const [answers, srs, sessions] = await Promise.all([all('answers'), all('srs'), all('mockSessions')]);
  answers.sort((a, b) => b.answeredAt.localeCompare(a.answeredAt));
  sessions.sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
  return { answers, srs, sessions };
}

function isDue(state, now = Date.now()) {
  return Boolean(state?.nextReviewAt && Date.parse(state.nextReviewAt) <= now);
}

function homeMarkup(data) {
  const questionIds = new Set(pack.questions.map((question) => question.id));
  const due = data.srs.filter((item) => questionIds.has(item.problemId) && isDue(item)).length;
  const last = data.answers[0];
  const answeredIds = new Set(data.answers.filter((item) => questionIds.has(item.problemId)).map((item) => item.problemId));
  const weaknesses = weaknessRows(data.answers);
  return `<section class="panel hero"><h1>${esc(config.title)}</h1><p>問題パック「${esc(pack.packId)}」を使った演習・復習ができます。</p><div class="row"><button class="button" data-route="practice">演習を始める</button><button class="button button-quiet" data-route="mock">模試を始める</button></div></section>
    <section class="panel"><h2>学習状況</h2><div class="stats"><div class="stat"><strong>${data.answers.length}</strong>解答履歴</div><div class="stat"><strong>${due}</strong>復習予定</div><div class="stat"><strong>${pack.questions.length - answeredIds.size}</strong>未解答</div></div>${last ? `<p class="muted">直近の解答：${new Date(last.answeredAt).toLocaleString('ja-JP')}</p>` : '<p class="muted">まだ解答履歴がありません。</p>'}</section>
    <section class="panel"><h2>苦手な分野</h2>${weaknessMarkup(weaknesses.slice(0, 4))}</section>`;
}

function weaknessRows(answers) {
  const bySubject = new Map(config.subjects.map((subject) => [subject.id, { name: subject.name, total: 0, correct: 0 }]));
  const byTopic = new Map();
  for (const answer of answers) {
    const question = pack.questions.find((item) => item.id === answer.problemId);
    if (!question) continue;
    const subject = bySubject.get(question.subject);
    if (subject) { subject.total += 1; if (answer.isCorrect) subject.correct += 1; }
    const key = `${question.subject}::${question.topic || '未分類'}`;
    const row = byTopic.get(key) || { name: `${config.subjects.find((item) => item.id === question.subject)?.name || question.subject} / ${question.topic || '未分類'}`, total: 0, correct: 0 };
    row.total += 1; if (answer.isCorrect) row.correct += 1; byTopic.set(key, row);
  }
  return [...bySubject.values(), ...byTopic.values()]
    .filter((row) => row.total)
    .map((row) => ({ ...row, accuracy: row.correct / row.total }))
    .sort((a, b) => a.accuracy - b.accuracy || b.total - a.total);
}

function weaknessMarkup(rows) {
  if (!rows.length) return '<p class="muted">解答すると分野ごとの正答率が表示されます。</p>';
  return `<ul class="list">${rows.map((row) => `<li><span>${esc(row.name)} <span class="muted">(${row.correct}/${row.total})</span></span><strong>${Math.round(row.accuracy * 100)}%</strong></li>`).join('')}</ul>`;
}

function practiceSetup() {
  shell(`<section class="panel"><h1>演習</h1><p>復習時期が来た問題、まだ解いていない問題を先に出します。</p><label for="practice-count">1回の問題数</label><select id="practice-count"><option value="5">5問</option><option value="10">10問</option><option value="all">すべて</option></select><p><button class="button" data-action="start-practice">演習を開始</button></p></section>`);
}

async function startPractice(count) {
  try {
    const data = await stateData();
    const latest = new Map();
    for (const answer of data.answers) if (!latest.has(answer.problemId)) latest.set(answer.problemId, answer);
    const states = new Map(data.srs.map((state) => [state.problemId, state]));
    const questions = [...pack.questions].sort((a, b) => {
      const sa = states.get(a.id), sb = states.get(b.id);
      const da = isDue(sa), dbDue = isDue(sb);
      if (da !== dbDue) return da ? -1 : 1;
      const aa = latest.get(a.id), ab = latest.get(b.id);
      if (!aa && ab) return -1;
      if (aa && !ab) return 1;
      return (Date.parse(sa?.nextReviewAt || '9999-12-31') || Infinity) - (Date.parse(sb?.nextReviewAt || '9999-12-31') || Infinity);
    }).slice(0, count === 'all' ? pack.questions.length : Number(count));
    practice = { questions, index: 0, selected: null, checked: false, correct: 0, saving: false, error: null };
    route = 'practice-run';
    renderPractice();
  } catch (error) {
    practice = null;
    route = 'practice';
    shell(`<section class="panel"><h1>演習を開始できません</h1><p class="notice error" role="alert">${esc(error.message || error)}</p><button class="button" data-route="practice">演習設定へ戻る</button></section>`);
  }
}

function renderPractice() {
  if (!practice || practice.index >= practice.questions.length) {
    const count = practice?.questions.length || 0;
    const correct = practice?.correct || 0;
    practice = null;
    route = 'practice-done';
    shell(`<section class="panel"><h1>演習完了</h1><p>${count}問中 ${correct}問正解です。</p><button class="button" data-route="home">ホームへ</button></section>`);
    return;
  }
  const question = practice.questions[practice.index];
  const progress = Math.round((practice.index / practice.questions.length) * 100);
  const choices = question.choices.map((choice) => `<label class="choice"><input type="radio" name="choice" value="${esc(choice.id)}" ${practice.selected === choice.id ? 'checked' : ''} ${practice.checked ? 'disabled' : ''}><span>${esc(choice.text)}</span></label>`).join('');
  let feedback = '';
  if (practice.checked) {
    const correct = practice.selected === question.correctChoiceId;
    feedback = `<div class="feedback ${correct ? '' : 'wrong'}" role="status"><strong>${correct ? '正解です' : '不正解です'}</strong><p>${esc(question.explanation)}</p></div><fieldset><legend>今回の手応え</legend><div class="rating-buttons"><button class="button button-quiet" data-rating="0" ${practice.saving ? 'disabled' : ''}>覚えていない</button><button class="button button-quiet" data-rating="1" ${practice.saving ? 'disabled' : ''}>難しかった</button><button class="button button-quiet" data-rating="2" ${practice.saving ? 'disabled' : ''}>できた</button><button class="button button-quiet" data-rating="3" ${practice.saving ? 'disabled' : ''}>簡単だった</button></div></fieldset>`;
  }
  const error = practice.error ? `<p class="notice error" role="alert">${esc(practice.error)}</p>` : '';
  shell(`<section class="panel"><div class="row"><span>${esc(config.subjects.find((item) => item.id === question.subject)?.name || question.subject)}</span><span class="muted">${practice.index + 1} / ${practice.questions.length}</span></div><div class="progress" aria-label="進行状況"><span style="width:${progress}%"></span></div><h1>${esc(question.question)}</h1><p class="muted">${esc(question.topic || '')}</p><fieldset><legend>正しいものを選択してください</legend>${choices}</fieldset>${error}${!practice.checked ? '<button class="button" data-action="check-answer" ' + (!practice.selected ? 'disabled' : '') + '>答えを確認</button>' : feedback}</section>`);
}

function mockSetup() {
  const number = Math.min(config.mockExam.questionCount, pack.questions.length);
  shell(`<section class="panel"><h1>模試</h1><p>${number}問・${config.mockExam.durationMinutes}分の設定です。時間終了時は自動で採点します。</p><button class="button" data-action="start-mock">模試を開始</button></section>`);
}

function shuffled(items) {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [result[index], result[swap]] = [result[swap], result[index]];
  }
  return result;
}

function startMock() {
  const questions = shuffled(pack.questions).slice(0, Math.min(config.mockExam.questionCount, pack.questions.length));
  mock = { questions, answers: Object.create(null), startedAt: new Date().toISOString(), endsAt: Date.now() + config.mockExam.durationMinutes * 60_000, finishing: false, error: null };
  route = 'exam';
  renderExam();
  clearInterval(timerId);
  timerId = setInterval(() => {
    if (!mock) return clearInterval(timerId);
    const left = mock.endsAt - Date.now();
    const timer = $('#timer');
    if (timer) timer.textContent = formatTime(left);
    if (left <= 0) finishMock(true);
  }, 1000);
}

function formatTime(ms) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function renderExam() {
  if (!mock) return mockSetup();
  const questionBlocks = mock.questions.map((question, index) => `<section class="panel"><h2>問題 ${index + 1} / ${mock.questions.length}</h2><p>${esc(question.question)}</p><fieldset><legend>${esc(config.subjects.find((item) => item.id === question.subject)?.name || question.subject)} / ${esc(question.topic || '')}</legend>${question.choices.map((choice) => `<label class="choice"><input type="radio" name="mock-${esc(question.id)}" value="${esc(choice.id)}" ${mock.answers[question.id] === choice.id ? 'checked' : ''}><span>${esc(choice.text)}</span></label>`).join('')}</fieldset></section>`).join('');
  const error = mock.error ? `<p class="notice error" role="alert">${esc(mock.error)}</p>` : '';
  shell(`<section class="panel"><div class="row"><h1>模試</h1><span class="timer" id="timer" role="timer">${formatTime(mock.endsAt - Date.now())}</span></div><p>未回答の問題は不正解として採点されます。</p>${error}</section>${questionBlocks}<button class="button" data-action="finish-mock" ${mock.finishing ? 'disabled' : ''}>採点する</button>`);
}

async function finishMock(timeUp = false) {
  const currentMock = mock;
  if (!currentMock || currentMock.finishing) return;
  currentMock.finishing = true;
  clearInterval(timerId);
  const total = currentMock.questions.length;
  const correct = currentMock.questions.filter((question) => currentMock.answers[question.id] === question.correctChoiceId).length;
  const record = { id: crypto.randomUUID(), packVersionAtStart: pack.packVersion, startedAt: currentMock.startedAt, finishedAt: new Date().toISOString(), questionCount: total, correctCount: correct, scorePercent: Math.round(correct / total * 100), timeUp, answers: currentMock.questions.map((question) => ({ problemId: question.id, selectedChoiceId: currentMock.answers[question.id] || null, isCorrect: currentMock.answers[question.id] === question.correctChoiceId })) };
  try {
    await save('mockSessions', record);
  } catch (error) {
    currentMock.finishing = false;
    currentMock.error = error.message || String(error);
    if (mock === currentMock && route === 'exam') renderExam();
    return;
  }
  if (mock !== currentMock || route !== 'exam') return;
  mockResult = { ...record, questions: currentMock.questions };
  mock = null;
  route = 'mock-result';
  renderMockResult();
}

function renderMockResult() {
  if (!mockResult) return mockSetup();
  const details = mockResult.questions.map((question, index) => {
    const result = mockResult.answers[index];
    return `<li><span>${index + 1}. ${esc(question.topic || question.id)}</span><strong>${result.isCorrect ? '正解' : '不正解'}</strong></li>`;
  }).join('');
  shell(`<section class="panel"><h1>模試結果</h1><p class="stats"><span class="stat"><strong>${mockResult.correctCount}/${mockResult.questionCount}</strong>正解</span><span class="stat"><strong>${mockResult.scorePercent}%</strong>正答率</span></p>${mockResult.timeUp ? '<p class="notice">制限時間で終了しました。</p>' : ''}<ul class="list">${details}</ul><button class="button" data-route="mock">もう一度</button></section>`);
}

async function renderWeakness(version) {
  const data = await stateData();
  if (version !== renderVersion) return;
  shell(`<section class="panel"><h1>弱点</h1><p>解答履歴から分野・単元ごとの正答率を集計しています。</p>${weaknessMarkup(weaknessRows(data.answers))}</section>`);
}

async function renderHistory(version) {
  const data = await stateData();
  if (version !== renderVersion) return;
  const answers = data.answers.slice(0, 50).map((answer) => {
    const question = pack.questions.find((item) => item.id === answer.problemId);
    return `<li><span>${esc(question?.topic || answer.problemId)}<br><small class="muted">${new Date(answer.answeredAt).toLocaleString('ja-JP')}</small></span><strong>${answer.isCorrect ? '正解' : '不正解'}</strong></li>`;
  }).join('');
  const mocks = data.sessions.slice(0, 10).map((item) => `<li><span>模試・${esc(new Date(item.finishedAt).toLocaleString('ja-JP'))}</span><strong>${esc(item.correctCount)}/${esc(item.questionCount)} (${esc(item.scorePercent)}%)</strong></li>`).join('');
  shell(`<section class="panel"><h1>履歴</h1><h2>演習</h2>${answers ? `<ul class="list">${answers}</ul>` : '<p class="muted">演習履歴はありません。</p>'}<h2>模試</h2>${mocks ? `<ul class="list">${mocks}</ul>` : '<p class="muted">模試履歴はありません。</p>'}</section>`);
}

async function renderData(version) {
  const data = await stateData();
  if (version !== renderVersion) return;
  shell(`<section class="panel"><h1>学習データ</h1><p>バックアップには解答履歴、復習状態、模試結果が含まれます。</p><p class="row"><button class="button" data-action="export-backup">JSONを書き出す</button><button class="button button-quiet" data-action="choose-restore">JSONを復元</button></p><p class="muted">現在のデータ：解答 ${data.answers.length}件、復習 ${data.srs.length}件、模試 ${data.sessions.length}件</p><p class="notice">復元すると、この端末にある同じ問題パックの学習データを置き換えます。先にバックアップを保存してください。</p></section>`);
}

async function render() {
  const version = ++renderVersion;
  const currentRoute = route;
  try {
    if (currentRoute === 'practice') return practiceSetup();
    if (currentRoute === 'practice-run') return renderPractice();
    if (currentRoute === 'practice-done') return shell(`<section class="panel"><h1>演習完了</h1><button class="button" data-route="home">ホームへ</button></section>`);
    if (currentRoute === 'mock') return mockSetup();
    if (currentRoute === 'exam') return renderExam();
    if (currentRoute === 'mock-result') return renderMockResult();
    if (currentRoute === 'weakness') return await renderWeakness(version);
    if (currentRoute === 'history') return await renderHistory(version);
    if (currentRoute === 'data') return await renderData(version);
    const data = await stateData();
    if (version === renderVersion) shell(homeMarkup(data));
  } catch (error) {
    if (version === renderVersion) {
      shell(`<section class="panel"><h1>表示できません</h1><p class="notice error" role="alert">${esc(error.message || error)}</p></section>`);
    }
  }
}
async function savePracticeAnswer(rating) {
  const currentPractice = practice;
  if (!currentPractice || currentPractice.saving) return;
  currentPractice.saving = true;
  currentPractice.error = null;
  const question = currentPractice.questions[currentPractice.index];
  const answeredAt = new Date().toISOString();
  try {
    const previous = (await all('srs')).find((item) => item.problemId === question.id);
    const isCorrect = currentPractice.selected === question.correctChoiceId;
    const answer = { answerId: crypto.randomUUID(), problemId: question.id, packVersionAtAnswer: pack.packVersion, selectedChoiceId: currentPractice.selected, isCorrect, rating, answeredAt };
    const interval = previous?.intervalDays || 0;
    let intervalDays = 0;
    let repetitions = previous?.repetitions || 0;
    let easeFactor = previous?.easeFactor || 2.5;
    let lapses = previous?.lapses || 0;
    if (rating === 0) { repetitions = 0; lapses += 1; intervalDays = 1; easeFactor = Math.max(1.3, easeFactor - 0.2); }
    else if (rating === 1) { repetitions = 0; intervalDays = 1; easeFactor = Math.max(1.3, easeFactor - 0.1); }
    else if (rating === 2) {
      repetitions += 1;
      if (repetitions === 1) intervalDays = 1;
      else if (repetitions === 2) intervalDays = 6;
      else intervalDays = Math.round(interval * easeFactor);
    } else {
      repetitions += 1;
      if (repetitions === 1) intervalDays = 4;
      else if (repetitions === 2) intervalDays = 8;
      else intervalDays = Math.round(interval * easeFactor * 1.3);
      easeFactor = Math.min(2.5, easeFactor + 0.15);
    }
    const nextReviewAt = new Date(Date.now() + intervalDays * 86_400_000).toISOString();
    const review = { problemId: question.id, algorithmVersion: 'sm2-lite-v1', repetitions, intervalDays, easeFactor, lapses, lastRating: rating, lastReviewedAt: answeredAt, nextReviewAt, updatedAt: answeredAt };
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(['answers', 'srs'], 'readwrite');
      transaction.objectStore('answers').put(answer);
      transaction.objectStore('srs').put(review);
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('解答を保存できませんでした'));
    });
    if (practice !== currentPractice || route !== 'practice-run') return;
    if (isCorrect) currentPractice.correct += 1;
    currentPractice.index += 1;
    currentPractice.selected = null;
    currentPractice.checked = false;
    currentPractice.saving = false;
    renderPractice();
  } catch (error) {
    currentPractice.saving = false;
    currentPractice.error = error.message || String(error);
    if (practice === currentPractice && route === 'practice-run') renderPractice();
  }
}

function onChange(event) {
  const target = event.target;
  if (target.name === 'choice' && practice) practice.selected = target.value;
  if (target.name?.startsWith('mock-') && mock) mock.answers[target.name.slice(5)] = target.value;
  if (target.id === 'practice-count') return;
  if (target.name === 'choice' && practice && !practice.checked) renderPractice();
}

async function onClick(event) {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.route) {
    const next = button.dataset.route;
    if (route === 'exam' && mock?.finishing) return;
    if (route === 'exam' && mock && next !== 'exam' && !confirm('模試を終了して移動しますか。現在の回答は保存されません。')) return;
    if (route === 'exam') { clearInterval(timerId); mock = null; }
    route = next;
    location.hash = next === 'home' ? '' : next;
    return render();
  }
  if (button.dataset.action === 'start-practice') return startPractice($('#practice-count').value);
  if (button.dataset.action === 'check-answer' && practice?.selected) {
    practice.checked = true;

    return renderPractice();
  }
  if (button.dataset.rating !== undefined && practice?.checked && !practice.saving) return savePracticeAnswer(Number(button.dataset.rating));
  if (button.dataset.action === 'start-mock') return startMock();
  if (button.dataset.action === 'finish-mock') return finishMock(false);
  if (button.dataset.action === 'export-backup') return exportBackup();
  if (button.dataset.action === 'choose-restore') return $('#restore-file').click();
}

async function exportBackup() {
  if (!db) return;
  let url;
  try {
    const [answers, srs, mockSessions, settings] = await Promise.all([all('answers'), all('srs'), all('mockSessions'), all('settings')]);
    const backup = { backupSchemaVersion: 1, appId: config.appId, packId: config.packId, exportedAt: new Date().toISOString(), answers, srs, mockSessions, settings: settings[0] || null };
    url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `study-backup-${new Date().toISOString().slice(0, 10)}.json`;
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    if (url) URL.revokeObjectURL(url);
    alert(`バックアップを書き出せませんでした: ${error.message || error}`);
  }
}

function validateBackup(value) {
  const validDate = (date) => typeof date === 'string' && Number.isFinite(Date.parse(date));
  if (!value || value.backupSchemaVersion !== 1 || value.appId !== config.appId || value.packId !== config.packId || !validDate(value.exportedAt) || !Array.isArray(value.answers) || !Array.isArray(value.srs) || !Array.isArray(value.mockSessions)) throw new Error('バックアップの形式、アプリID、問題パックIDが一致しません');
  const answerIds = new Set();
  for (const answer of value.answers) {
    if (!answer || typeof answer.answerId !== 'string' || !answer.answerId || answerIds.has(answer.answerId) || typeof answer.problemId !== 'string' || !answer.problemId || typeof answer.selectedChoiceId !== 'string' || !answer.selectedChoiceId || !Number.isInteger(answer.packVersionAtAnswer) || answer.packVersionAtAnswer < 1 || ![0, 1, 2, 3].includes(answer.rating) || typeof answer.isCorrect !== 'boolean' || !validDate(answer.answeredAt)) throw new Error(`不正な解答履歴です: ${answer?.problemId || '(IDなし)'}`);
    answerIds.add(answer.answerId);
    const question = pack.questions.find((item) => item.id === answer.problemId);
    if (question && answer.packVersionAtAnswer === pack.packVersion) {
      const hasSelectedChoice = question.choices.some((choice) => choice.id === answer.selectedChoiceId);
      const isActuallyCorrect = answer.selectedChoiceId === question.correctChoiceId;
      if (!hasSelectedChoice || answer.isCorrect !== isActuallyCorrect) throw new Error(`解答内容が問題と一致しません: ${answer.problemId}`);
    }
  }
  const reviewIds = new Set();
  for (const state of value.srs) {
    if (!state || typeof state.problemId !== 'string' || !state.problemId || reviewIds.has(state.problemId) || state.algorithmVersion !== 'sm2-lite-v1' || !Number.isInteger(state.repetitions) || state.repetitions < 0 || !Number.isFinite(state.easeFactor) || state.easeFactor < 1.3 || !Number.isInteger(state.intervalDays) || state.intervalDays < 0 || !Number.isInteger(state.lapses) || state.lapses < 0 || ![null, 0, 1, 2, 3].includes(state.lastRating) || (state.lastReviewedAt !== null && !validDate(state.lastReviewedAt)) || (state.nextReviewAt !== null && !validDate(state.nextReviewAt)) || !validDate(state.updatedAt)) throw new Error(`不正な復習状態です: ${state?.problemId || '(IDなし)'}`);
    reviewIds.add(state.problemId);
  }
  const sessionIds = new Set();
  for (const session of value.mockSessions) {
    if (!session || typeof session.id !== 'string' || !session.id || sessionIds.has(session.id) || !validDate(session.startedAt) || !validDate(session.finishedAt) || (session.packVersionAtStart !== undefined && (!Number.isInteger(session.packVersionAtStart) || session.packVersionAtStart < 1)) || !Number.isInteger(session.questionCount) || session.questionCount < 1 || !Number.isInteger(session.correctCount) || session.correctCount < 0 || session.correctCount > session.questionCount || !Number.isInteger(session.scorePercent) || session.scorePercent < 0 || session.scorePercent > 100 || typeof session.timeUp !== 'boolean' || !Array.isArray(session.answers) || session.answers.length !== session.questionCount) throw new Error(`不正な模試履歴です: ${session?.id || '(IDなし)'}`);
    sessionIds.add(session.id);
    const sessionQuestionIds = new Set();
    for (const answer of session.answers) {
      if (!answer || typeof answer.problemId !== 'string' || !answer.problemId || sessionQuestionIds.has(answer.problemId) || (answer.selectedChoiceId !== null && (typeof answer.selectedChoiceId !== 'string' || !answer.selectedChoiceId)) || typeof answer.isCorrect !== 'boolean' || (answer.selectedChoiceId === null && answer.isCorrect)) throw new Error(`不正な模試解答です: ${session.id}`);
      sessionQuestionIds.add(answer.problemId);
      const question = session.packVersionAtStart === pack.packVersion ? pack.questions.find((item) => item.id === answer.problemId) : null;
      if (question) {
        const hasSelectedChoice = answer.selectedChoiceId === null || question.choices.some((choice) => choice.id === answer.selectedChoiceId);
        const isActuallyCorrect = answer.selectedChoiceId === question.correctChoiceId;
        if (!hasSelectedChoice || answer.isCorrect !== isActuallyCorrect) throw new Error(`模試解答が問題と一致しません: ${session.id}/${answer.problemId}`);
      }
    }
    const correctCount = session.answers.filter((answer) => answer.isCorrect).length;
    if (session.correctCount !== correctCount || session.scorePercent !== Math.round(correctCount / session.questionCount * 100)) throw new Error(`模試の得点が解答内容と一致しません: ${session.id}`);
  }
  if (value.settings !== null && (!value.settings || value.settings.id !== 'main' || !validDate(value.settings.updatedAt))) throw new Error('不正な設定データです');
}

async function restoreFile(event) {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const backup = JSON.parse(await file.text());
    validateBackup(backup);
    if (!confirm('現在のこの問題パックの学習データを、バックアップの内容に置き換えます。続けますか。')) return;
    await writeBackupStores(backup);
    alert('バックアップを復元しました。');
    route = 'home';
    location.hash = '';
    render();
  } catch (error) {
    alert(`復元できませんでした: ${error.message || error}`);
  }
}

loadApp().catch((error) => {
  app.innerHTML = `<section class="panel"><h1>起動できません</h1><p class="notice error" role="alert">${esc(error.message || error)}</p><p>ローカルサーバー経由で開き、設定と問題パックを確認してください。</p></section>`;
});
