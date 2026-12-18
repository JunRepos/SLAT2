import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.0.0/firebase-app.js';
import {
  getAuth, onAuthStateChanged, signInAnonymously, signInWithEmailAndPassword, signOut, deleteUser,
  connectAuthEmulator, EmailAuthProvider, reauthenticateWithCredential, updatePassword,
} from 'https://www.gstatic.com/firebasejs/12.0.0/firebase-auth.js';
import {
  getFirestore, connectFirestoreEmulator, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc,
  collection, query, limit, runTransaction, writeBatch,
} from 'https://www.gstatic.com/firebasejs/12.0.0/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';
import { SEED_TEAMS, makeSessions } from './seed.js';

// ---------- Firebase ----------

// http://localhost:5000/?emulator 로 열면 로컬 에뮬레이터(demo-slat)에 연결한다.
const USE_EMULATOR = ['localhost', '127.0.0.1'].includes(location.hostname)
  && new URLSearchParams(location.search).has('emulator');
const CONFIGURED = USE_EMULATOR || !String(firebaseConfig.apiKey).startsWith('YOUR_');

const fbApp = initializeApp(USE_EMULATOR
  ? { apiKey: 'demo-key', authDomain: 'demo-slat.firebaseapp.com', projectId: 'demo-slat' }
  : firebaseConfig);
const auth = getAuth(fbApp);
const db = getFirestore(fbApp);
if (USE_EMULATOR) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  connectFirestoreEmulator(db, '127.0.0.1', 8080);
}

const $app = document.getElementById('app');
const $ = sel => document.querySelector(sel);
const $$ = sel => [...document.querySelectorAll(sel)];

const state = { me: null, ready: false, linking: false, dirty: false };

const STATUS = {
  empty: { label: '미작성', cls: 'st-empty' },
  draft: { label: '작성 중', cls: 'st-draft' },
  submitted: { label: '제출됨', cls: 'st-submitted' },
  revise: { label: '요청됨', cls: 'st-revise' },
  approved: { label: '확인 완료', cls: 'st-approved' },
};
const DONE = ['submitted', 'revise', 'approved'];
const LOG_TEXT_FIELDS = ['content', 'results', 'issues', 'nextPlan', 'references'];
const ATT_MARKS = ['출석', '지각', '조퇴', '결석', '공결'];
const BUDGET_PER_PERSON = 25000;

// ---------- 공통 도우미 ----------

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${m}/${d}(${'일월화수목금토'[new Date(y, m - 1, d).getDay()]})`;
}

function fmtDateTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function badge(status, date) {
  const today = todayStr();
  if (!DONE.includes(status)) {
    if (date < today) return `<span class="badge overdue">${status === 'draft' ? '작성 중·기한 지남' : '미제출'}</span>`;
    if (date === today) return `<span class="badge today">오늘 차시</span>`;
  }
  const s = STATUS[status] || STATUS.empty;
  return `<span class="badge ${s.cls}">${s.label}</span>`;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 2400);
}

function block(title, text) {
  return `<div class="readonly-block"><h3>${esc(title)}</h3>${text && String(text).trim() ? `<div>${esc(text)}</div>` : '<div class="empty">작성 안 됨</div>'}</div>`;
}

function fmtWon(n) {
  return `${Number(n || 0).toLocaleString('ko-KR')}원`;
}

// 팀 예산 한도 = 인원 × 1인당 금액. 남은 예산은 구매 예정까지 뺀 값.
function budgetOf(team) {
  const purchases = team.purchases || [];
  const sum = arr => arr.reduce((n, p) => n + (Number(p.amount) || 0), 0);
  const limit = team.members.length * BUDGET_PER_PERSON;
  const spent = sum(purchases.filter(p => p.status === '구매완료'));
  const pending = sum(purchases.filter(p => p.status !== '구매완료'));
  const planned = (team.budget || []).reduce((n, b) => n + (Number(b.total) || 0), 0);
  return { limit, spent, pending, planned, remaining: limit - spent - pending };
}

function budgetBar(b) {
  const max = Math.max(b.limit, b.spent + b.pending) || 1;
  return `<div class="progress budget-bar"><span style="width:${b.spent / max * 100}%;background:var(--accent)"></span><span style="width:${b.pending / max * 100}%;background:#e0b04a"></span></div>`;
}

function won(n) {
  return n ? Number(n).toLocaleString('ko-KR') : '';
}

function friendlyError(e) {
  const map = {
    'auth/invalid-credential': '이메일 또는 비밀번호가 올바르지 않습니다.',
    'auth/invalid-email': '이메일 형식이 올바르지 않습니다.',
    'auth/wrong-password': '비밀번호가 올바르지 않습니다.',
    'auth/too-many-requests': '시도가 너무 많습니다. 잠시 후 다시 시도하세요.',
    'auth/operation-not-allowed': 'Firebase 콘솔에서 해당 로그인 방식(익명/이메일)이 꺼져 있습니다.',
    'auth/configuration-not-found': 'Firebase 콘솔에서 Authentication이 아직 설정되지 않았습니다. (Authentication → 시작하기)',
    'auth/network-request-failed': '네트워크에 연결할 수 없습니다.',
    'auth/weak-password': '비밀번호는 6자 이상이어야 합니다.',
    'permission-denied': '권한이 없습니다. 다시 로그인해 주세요.',
    'unavailable': '서버에 연결할 수 없습니다. 인터넷 연결을 확인하세요.',
  };
  return map[e?.code] || e?.message || '알 수 없는 오류가 발생했습니다.';
}

window.addEventListener('beforeunload', e => {
  if (state.dirty) { e.preventDefault(); e.returnValue = ''; }
});

// ---------- 데이터 ----------

// 학생이 새 기록을 만들 때의 기본값 (보안 규칙이 허용하는 필드만)
const studentDefaults = () => ({
  content: '', results: '', issues: '', nextPlan: '', references: '',
  attendance: [], contributions: {}, history: [],
});

const emptyLog = () => ({
  status: 'empty', rev: 0,
  content: '', results: '', issues: '', nextPlan: '', references: '',
  attendance: [], contributions: {}, feedback: '', history: [],
});

async function fetchLogs(teamId) {
  const logs = {};
  (await getDocs(collection(db, 'teams', teamId, 'logs'))).forEach(d => {
    logs[d.id] = { ...emptyLog(), ...d.data() };
  });
  return logs;
}

async function fetchAttendance(teamId) {
  const att = {};
  (await getDocs(collection(db, 'teams', teamId, 'attendance'))).forEach(d => {
    att[d.id] = { marks: {}, notes: {}, ...d.data() };
  });
  return att;
}

async function fetchTeam(teamId) {
  const snap = await getDoc(doc(db, 'teams', teamId));
  if (!snap.exists()) throw new Error('팀을 찾을 수 없습니다.');
  const team = { id: snap.id, ...snap.data() };
  const [found, attendance] = await Promise.all([fetchLogs(teamId), fetchAttendance(teamId)]);
  const logs = {};
  for (const s of team.sessions) logs[s.no] = found[s.no] || emptyLog();
  return { team, logs, attendance };
}

async function fetchAllTeams() {
  const snaps = await getDocs(collection(db, 'teams'));
  const teams = snaps.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || a.name.localeCompare(b.name, 'ko'));
  await Promise.all(teams.map(async t => {
    [t.logs, t.attendance] = await Promise.all([fetchLogs(t.id), fetchAttendance(t.id)]);
  }));
  return teams;
}

// 기록 저장/제출. rev가 다르면 다른 팀원이 먼저 저장한 것이므로 막는다.
async function saveLog(team, no, action, fields, baseRev) {
  const ref = doc(db, 'teams', team.id, 'logs', String(no));
  const me = state.me;
  if (me.preview) throw new Error(PREVIEW_BLOCK);
  const who = me.role === 'teacher' ? '담당 교사' : `${me.sid} ${me.name}`;
  await runTransaction(db, async tx => {
    const snap = await tx.get(ref);
    const cur = snap.exists() ? snap.data() : null;
    const curRev = cur?.rev || 0;
    if (cur?.status === 'approved' && me.role !== 'teacher') throw new Error('선생님 확인이 끝난 기록은 수정할 수 없습니다.');
    if (curRev !== baseRev) throw new Error('다른 팀원(또는 선생님)이 먼저 이 기록을 수정했습니다. 내용을 복사해 두고 새로고침한 뒤 다시 저장하세요.');
    const now = new Date().toISOString();
    const next = {
      ...(cur || studentDefaults()),
      ...fields,
      rev: curRev + 1,
      updatedAt: now,
      updatedBy: who,
      history: [{ at: now, by: who, action: action === 'submit' ? '제출' : '저장' }, ...(cur?.history || [])].slice(0, 30),
    };
    if (action === 'submit') {
      next.status = 'submitted';
      next.submittedAt = now;
    } else {
      next.status = !cur || ['draft', 'empty'].includes(cur.status) ? 'draft' : cur.status;
    }
    tx.set(ref, next);
  });
}

// 교사가 기록 상태를 바꾼다. 아직 없는 기록이면 새로 만든다(작성 요청 등).
async function setLogStatus(teamId, no, status, feedback, assignee) {
  const ref = doc(db, 'teams', teamId, 'logs', String(no));
  await runTransaction(db, async tx => {
    const snap = await tx.get(ref);
    const cur = snap.exists() ? snap.data() : emptyLog();
    const hasContent = !!(cur.content || '').trim();
    const next = status === 'draft' && !hasContent ? 'empty' : status;
    const now = new Date().toISOString();
    const label = { approved: '확인 완료', revise: hasContent ? '보완 요청' : '작성 요청', submitted: '제출 처리', draft: '미제출로 변경', empty: '미제출로 변경' }[next];
    tx.set(ref, {
      ...cur,
      status: next,
      feedback,
      feedbackAt: now,
      assignee: assignee || '',
      rev: (cur.rev || 0) + 1,
      history: [{ at: now, by: '담당 교사', action: label }, ...(cur.history || [])].slice(0, 30),
    });
  });
}

// 계획서 저장: 팀 문서와 로그인 명단(roster)을 한 번에 쓴다.
async function saveTeam(oldTeam, draft) {
  const sids = new Set();
  for (const m of draft.members) {
    if (!/^[0-9A-Za-z-]{1,20}$/.test(m.sid)) throw new Error(`학번 '${m.sid}'이(가) 올바르지 않습니다.`);
    if (!m.name) throw new Error(`학번 ${m.sid}의 이름을 입력하세요.`);
    if (sids.has(m.sid)) throw new Error(`학번 ${m.sid}이(가) 중복되었습니다.`);
    sids.add(m.sid);
  }
  await Promise.all([...sids].map(async sid => {
    const r = await getDoc(doc(db, 'roster', sid));
    if (r.exists() && r.data().teamId !== oldTeam.id) throw new Error(`학번 ${sid}은(는) 이미 다른 팀에 있습니다.`);
  }));

  const batch = writeBatch(db);
  const { id, logs, ...rest } = draft;
  batch.set(doc(db, 'teams', oldTeam.id), {
    ...rest,
    members: draft.members.map(({ sid, name, role }) => ({ sid, name, role })),
    budget: draft.budget.filter(b => b.item),
  });
  for (const m of draft.members) {
    batch.set(doc(db, 'roster', m.sid), { name: m.name, teamId: oldTeam.id });
  }
  for (const old of oldTeam.members) {
    if (!sids.has(old.sid)) batch.delete(doc(db, 'roster', old.sid));
  }
  await batch.commit();
}

async function importSeed() {
  const batch = writeBatch(db);
  SEED_TEAMS.forEach((t, i) => {
    const { id, ...data } = t;
    batch.set(doc(db, 'teams', id), { ...data, order: i + 1 });
    for (const m of t.members) batch.set(doc(db, 'roster', m.sid), { name: m.name, teamId: id });
  });
  await batch.commit();
}

// ---------- 로그인 ----------

async function resolveMe(user) {
  if (!user) return null;
  if (user.isAnonymous) {
    try {
      const l = await getDoc(doc(db, 'links', user.uid));
      if (!l.exists()) return null;
      const { sid } = l.data();
      const r = await getDoc(doc(db, 'roster', sid));
      return { role: 'student', uid: user.uid, sid, name: r.data().name, teamId: r.data().teamId };
    } catch {
      return null; // 접속코드가 바뀌었거나 명단에서 빠진 경우
    }
  }
  try {
    await getDocs(query(collection(db, 'teams'), limit(1)));
    return { role: 'teacher', uid: user.uid, email: user.email };
  } catch (e) {
    console.error('교사 권한 확인 실패', e);
    return { role: 'unauthorized', email: user.email, code: e.code || e.message };
  }
}

async function studentLogin(sid, name) {
  state.linking = true;
  try {
    if (auth.currentUser && !auth.currentUser.isAnonymous) await signOut(auth);
    if (!auth.currentUser) await signInAnonymously(auth);
    const uid = auth.currentUser.uid;
    try {
      await setDoc(doc(db, 'links', uid), { sid, name, at: new Date().toISOString() });
    } catch (e) {
      if (e.code === 'permission-denied') throw new Error('학번과 이름이 선생님이 등록한 명단과 다릅니다. 명단에 어떻게 적혀 있는지 선생님께 확인하세요.');
      throw e;
    }
    const r = await getDoc(doc(db, 'roster', sid));
    state.me = { role: 'student', uid, sid, name: r.data().name, teamId: r.data().teamId };
  } finally {
    state.linking = false;
  }
}

async function logout() {
  try {
    Object.keys(localStorage).filter(k => k.startsWith('slat-report:')).forEach(k => localStorage.removeItem(k));
  } catch { /* 무시 */ }
  const user = auth.currentUser;
  if (user?.isAnonymous) {
    await deleteDoc(doc(db, 'links', user.uid)).catch(() => {});
    await deleteUser(user).catch(() => signOut(auth));
  } else {
    await signOut(auth);
  }
  state.me = null;
  location.hash = '#/login';
}

// ---------- 학생 화면 미리보기 (교사) ----------
// 교사 로그인은 그대로 둔 채 화면만 그 학생이 보는 대로 그린다. 미리보기 중에는 저장이 막힌다.

async function startPreview(teamId, sid) {
  const snap = await getDoc(doc(db, 'teams', teamId));
  const m = snap.exists() && snap.data().members.find(x => x.sid === sid);
  if (!m) throw new Error('팀원을 찾을 수 없습니다.');
  state.teacher = state.me;
  state.me = { role: 'student', uid: state.me.uid, sid, name: m.name, teamId, preview: true };
  location.replace(`#/team/${teamId}/report`);
}

function endPreview() {
  state.me = state.teacher;
  state.teacher = null;
  location.hash = '#/dashboard';
}

const PREVIEW_BLOCK = '미리보기 중에는 저장되지 않습니다. 실제로 고치려면 교사 화면으로 돌아가세요.';

// ---------- 레이아웃 ----------

function page(html, active) {
  const me = state.me;
  const links = me.role === 'teacher'
    ? [['dashboard', '#/dashboard', '대시보드'], ['logs', '#/logs', '차시 기록'], ['attendance', '#/attendance', '출결'], ['reports', '#/reports', '최종 보고서'], ['seteuk', '#/seteuk', '세특'], ['budget', '#/budget', '예산'], ['pins', '#/pins', '접속 안내'], ['settings', '#/settings', '설정']]
    : [['report', `#/team/${me.teamId}/report`, '최종 보고서'], ['poster', `#/team/${me.teamId}/poster`, '포스터'], ['guide', '#/poster-guide', '포스터 가이드']];
  $app.innerHTML = `
    <header class="topbar"><div class="wrap topbar-in">
      <a class="brand" href="#/">SLAT<span>학교주도활동 기록장</span></a>
      <nav>${links.map(([k, h, t]) => `<a href="${h}" class="${k === active ? 'active' : ''}">${t}</a>`).join('')}</nav>
      <div class="who">${me.role === 'teacher' ? '담당 교사' : esc(`${me.sid} ${me.name}`)}${USE_EMULATOR ? ' <span class="badge st-draft">에뮬레이터</span>' : ''}<button class="btn-ghost" id="logout">${me.preview ? '미리보기 끝내기' : '로그아웃'}</button></div>
    </div></header>
    ${me.preview ? `<div class="preview-bar no-print"><div class="wrap">👀 <b>${esc(me.name)}</b> 학생에게 보이는 화면입니다. 눌러 보고 써 볼 수 있지만 저장은 되지 않습니다.</div></div>` : ''}
    <main class="wrap">${html}</main>`;
  $('#logout').onclick = me.preview ? endPreview : logout;
}

// ---------- 라우터 ----------

async function route() {
  if (!state.ready) return;
  state.dirty = false;
  document.getElementById('poster-page-style')?.remove();
  window.onresize = null;
  const me = state.me;
  if (!me) return renderLogin();
  if (me.role === 'unauthorized') return renderUnauthorized();

  const parts = (location.hash.slice(1) || '/').split('/').filter(Boolean);
  const home = me.role === 'teacher' ? '#/dashboard' : `#/team/${me.teamId}/report`;
  try {
    if (parts[0] === 'poster-guide') return renderPosterGuide();
    if (me.role === 'teacher') {
      if (parts[0] === 'preview' && parts[1] && parts[2]) return await startPreview(parts[1], parts[2]);
      if (parts[0] === 'dashboard') return await renderDashboard();
      if (parts[0] === 'logs') return await renderLogsOverview();
      if (parts[0] === 'pins') return await renderPins();
      if (parts[0] === 'attendance') return await renderAttendance(Number(parts[1]) || 0);
      if (parts[0] === 'budget') return await renderBudgetOverview();
      if (parts[0] === 'reports') return await renderReports(parts[1] === 'all', parts[2]);
      if (parts[0] === 'seteuk') return parts[1] && parts[2] ? await renderSeteuk(parts[1], decodeURIComponent(parts[2])) : await renderSeteukList();
      if (parts[0] === 'team' && parts[1] && parts[2] === 'report' && parts[3]) return await renderReport(parts[1], parts[3]);
      if (parts[0] === 'team' && parts[1] && parts[2] === 'poster') return await renderPoster(parts[1]);
      if (parts[0] === 'team' && parts[2] === 's' && parts[3] && parts[4] === 'edit') return await renderLog(parts[1], Number(parts[3]), true);
      if (parts[0] === 'settings') return renderSettings();
      if (parts[0] === 'team' && parts[1] && parts[2] === 'edit') return await renderEdit(parts[1]);
    }
    // 학생은 최종 보고서만 쓴다. 차시별 기록 화면은 교사만 본다(지난 기록 확인용).
    if (me.role === 'student') {
      if (parts[0] === 'team' && parts[1] === me.teamId && parts[2] === 'report' && !parts[3]) return await renderReport(me.teamId, me.sid);
      if (parts[0] === 'team' && parts[1] === me.teamId && parts[2] === 'poster' && !parts[3]) return await renderPoster(me.teamId);
      return location.replace(home);
    }
    if (parts[0] === 'team' && parts[1]) {
      if (parts[2] === 's' && parts[3] && !parts[4]) return await renderLog(parts[1], Number(parts[3]));
      if (parts[2] === 'info') return await renderInfo(parts[1]);
      if (parts[2] === 'budget') return await renderTeamBudget(parts[1]);
      if (!parts[2]) return await renderTeam(parts[1]);
    }
    location.replace(home);
  } catch (e) {
    console.error(e);
    page(`<div class="card"><h2>문제가 생겼습니다</h2><p>${esc(friendlyError(e))}</p><a class="btn" href="${home}">처음으로</a></div>`);
  }
}
window.addEventListener('hashchange', route);

// ---------- 설정 안내 / 권한 없음 ----------

function renderSetupNeeded() {
  $app.innerHTML = `
    <div class="login-wrap"><div class="login-card" style="max-width:520px">
      <h1>⚙ Firebase 설정 필요</h1>
      <p class="muted">public/firebase-config.js 에 Firebase 웹 앱 설정값을 넣어야 사용할 수 있습니다. README의 [Firebase 설정] 순서를 따라 주세요.</p>
      <p class="small muted">로컬 테스트는 에뮬레이터 실행 후 <code>http://localhost:5000/?emulator</code> 로 접속하세요.</p>
    </div></div>`;
}

function renderUnauthorized() {
  const { email, code } = state.me;
  const denied = code === 'permission-denied';
  $app.innerHTML = `
    <div class="login-wrap"><div class="login-card">
      <h1>${denied ? '권한 없음' : '연결 오류'}</h1>
      <p class="muted">${denied
        ? `<b>${esc(email)}</b> 계정은 교사로 등록되어 있지 않습니다. Firebase 콘솔에 게시된 규칙의 교사 이메일 목록(<code>isTeacher</code>)에 이 이메일이 있는지 확인하세요.`
        : `교사 권한을 확인하는 중 오류가 났습니다. 잠시 후 다시 시도하세요.`}</p>
      <p class="small muted">로그인 계정: ${esc(email)} · 오류 코드: <code>${esc(code)}</code></p>
      <button class="btn-primary" id="out">다른 계정으로 로그인</button>
    </div></div>`;
  $('#out').onclick = logout;
}

// ---------- 로그인 화면 ----------

function renderLogin() {
  $app.innerHTML = `
    <div class="login-wrap"><div class="login-card">
      <h1>📒 SLAT 기록장</h1>
      <p class="muted">학교주도활동 주제 탐구 프로젝트 · 차시별 활동 기록</p>
      <div class="tabs">
        <button class="tab active" data-tab="student">학생</button>
        <button class="tab" data-tab="teacher">교사</button>
      </div>
      <form id="f-student">
        <div class="field"><label for="sid">학번</label><input type="text" id="sid" inputmode="numeric" autocomplete="off" required></div>
        <div class="field"><label for="sname">이름</label><input type="text" id="sname" autocomplete="off" required></div>
        <button class="btn-primary" type="submit">로그인</button>
      </form>
      <form id="f-teacher" hidden>
        <div class="field"><label for="temail">이메일</label><input type="text" id="temail" inputmode="email" autocomplete="username" required></div>
        <div class="field"><label for="tpw">비밀번호</label><input type="password" id="tpw" autocomplete="current-password" required></div>
        <button class="btn-primary" type="submit">로그인</button>
      </form>
      <p class="err" id="login-err"></p>
    </div></div>`;

  $$('.tab').forEach(tab => tab.onclick = () => {
    $$('.tab').forEach(t => t.classList.toggle('active', t === tab));
    $('#f-student').hidden = tab.dataset.tab !== 'student';
    $('#f-teacher').hidden = tab.dataset.tab !== 'teacher';
    $('#login-err').textContent = '';
  });

  const run = async (form, fn) => {
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    $('#login-err').textContent = '';
    try {
      await fn();
    } catch (e) {
      $('#login-err').textContent = friendlyError(e);
    } finally {
      btn.disabled = false;
    }
  };
  $('#f-student').onsubmit = e => {
    e.preventDefault();
    run(e.target, async () => {
      await studentLogin($('#sid').value.trim(), $('#sname').value.trim());
      location.hash = `#/team/${state.me.teamId}/report`;
      route();
    });
  };
  $('#f-teacher').onsubmit = e => {
    e.preventDefault();
    run(e.target, () => signInWithEmailAndPassword(auth, $('#temail').value.trim(), $('#tpw').value));
  };
  $('#sid').focus();
}

// ---------- 교사 대시보드: 학생별 출결과 최종 보고서 ----------

async function renderDashboard() {
  const teams = await fetchAllTeams();
  if (!teams.length) return renderLogsOverview(teams);
  let blocked = false;
  await Promise.all(teams.map(async t => {
    t.reports = await fetchReports(t.id);
    if (!t.reports) { blocked = true; t.reports = {}; }
  }));
  const today = todayStr();
  const all = teams.flatMap(t => t.members.map(m => ({ t, m, r: t.reports[m.sid] || emptyReport() })));
  const n = st => all.filter(x => x.r.status === st).length;
  const mark = (t, s, m) => t.attendance[s.no]?.marks?.[m.sid] || '';
  const countMark = k => teams.reduce((sum, t) => sum + t.members.reduce((x, m) => x + t.sessions.filter(s => mark(t, s, m) === k).length, 0), 0);
  // 날짜가 지났는데 출결을 하나도 입력하지 않은 차시
  const maxNo = Math.max(...teams.map(t => t.sessions.length));
  const refSessions = teams.find(t => t.sessions.length === maxNo).sessions;
  const unmarked = refSessions.filter(s => s.date <= today && teams.some(t => t.members.length && t.sessions.some(x => x.no === s.no) && !Object.keys(t.attendance[s.no]?.marks || {}).length));
  const masked = teams.flatMap(t => t.members.filter(m => m.name.includes('0')).map(m => ({ t, m })));

  const teamTable = t => `
    <div class="section-title"><h2>${esc(t.name)} <span class="small muted" style="font-weight:400">${esc(t.topic)}</span></h2>
      <span class="small"><a href="#/team/${t.id}">차시 기록</a> · <a href="#/team/${t.id}/poster">포스터</a> · <a href="#/team/${t.id}/info">계획서</a></span></div>
    <div class="table-scroll"><table class="att-summary dash-table">
      <thead><tr><th>학생</th>${t.sessions.map(s => `<th class="c" title="${fmtDate(s.date)}"><a href="#/attendance/${s.no}">${s.no}</a></th>`).join('')}<th class="c">결석</th><th class="c">지각·조퇴</th><th>최종 보고서</th></tr></thead>
      <tbody>${t.members.map(m => {
        const row = t.sessions.map(s => mark(t, s, m));
        const r = t.reports[m.sid] || emptyReport();
        const late = row.filter(v => v === '지각' || v === '조퇴').length;
        return `<tr>
          <td class="nm"><b>${esc(m.name)}</b> <span class="small muted">${esc(m.sid)}</span></td>
          ${row.map((v, i) => `<td class="c ${MARK_CLS[v] || ''}" title="${v || (t.sessions[i].date <= today ? '미입력' : '')}">${v ? MARK_ABBR[v] : t.sessions[i].date <= today ? '<span class="muted">·</span>' : ''}</td>`).join('')}
          <td class="c ${row.includes('결석') ? 'm-absent' : ''}">${row.filter(v => v === '결석').length || ''}</td>
          <td class="c ${late ? 'm-late' : ''}">${late || ''}</td>
          <td class="rp">${blocked ? '<span class="muted small">규칙 배포 필요</span>' : `<a href="#/team/${t.id}/report/${esc(m.sid)}"><span class="badge ${STATUS[r.status].cls}">${STATUS[r.status].label}</span></a>${r.status === 'submitted' ? ` <a class="btn btn-sm" href="#/team/${t.id}/report/${esc(m.sid)}">검토하기</a>` : ''}`}</td>
        </tr>`;
      }).join('') || '<tr><td class="muted">팀원이 없습니다.</td></tr>'}</tbody>
    </table></div>`;

  page(`
    <div class="page-head">
      <div><h1>대시보드</h1><p class="muted small">오늘 ${fmtDate(today)} · 학생별 출결과 최종 보고서 제출 현황입니다. 차시별 활동 기록은 <a href="#/logs">[차시 기록]</a> 탭에 있습니다.</p></div>
      <div class="actions"><a class="btn" href="#/attendance">출결 입력</a><a class="btn" href="#/reports">최종 보고서 전체</a></div>
    </div>
    ${masked.length ? `<div class="feedback-box revise" style="margin-bottom:16px">
      <b>⚠ 이름이 가려진 팀원이 ${masked.length}명 있습니다 — 학생이 로그인할 수 없습니다</b>
      <div class="small" style="margin-top:4px">각 팀 <b>[계획서]</b>에서 실명(과 실제 학번)으로 고쳐 주세요.</div>
    </div>` : ''}
    ${blocked ? `<div class="feedback-box revise" style="margin-bottom:16px"><b>⚠ ${RULES_NOTICE}</b> <span class="small"><code>firestore.rules</code>를 다시 게시해 주세요.</span></div>` : ''}
    <div class="stats">
      <div class="stat"><div class="num">${teams.length}<small> 팀</small></div><div class="lbl">참여 학생 ${all.length}명</div></div>
      <div class="stat"><div class="num">${n('submitted') + n('approved') + n('revise')}<small> / ${all.length}</small></div><div class="lbl">최종 보고서 제출</div></div>
      <div class="stat ${n('submitted') ? 'alert' : ''}"><div class="num">${n('submitted')}</div><div class="lbl">보고서 확인 대기</div></div>
      <div class="stat ${n('empty') + n('draft') ? 'alert' : ''}"><div class="num">${n('empty') + n('draft')}</div><div class="lbl">보고서 미제출 (작성 중 ${n('draft')})</div></div>
      <div class="stat"><div class="num">${countMark('결석')}</div><div class="lbl">결석 누계 · 지각 ${countMark('지각')} · 조퇴 ${countMark('조퇴')}</div></div>
    </div>
    ${unmarked.length ? `<p class="small" style="margin:14px 0 0">출결을 아직 입력하지 않은 차시: ${unmarked.map(s => `<a href="#/attendance/${s.no}">${s.no}차시(${fmtDate(s.date)})</a>`).join(' · ')}</p>` : ''}
    ${teams.map(teamTable).join('')}
    <p class="legend" style="margin-top:14px">○ 출석 · 지 지각 · 조 조퇴 · × 결석 · 공 공결 · <span class="muted">·</span> 미입력 — 차시 번호를 누르면 그 차시 출결을 입력합니다.</p>`, 'dashboard');
}

// ---------- 교사: 차시 기록 현황 ----------

async function renderLogsOverview(given) {
  const teams = given || await fetchAllTeams();

  if (!teams.length) {
    page(`
      <div class="card" style="max-width:560px">
        <h1>시작하기</h1>
        <p>아직 팀이 없습니다. 제출된 계획서 3개(Unity, 2팀, 알루미늄 샌드위치)를 불러오거나 새 팀을 만드세요.</p>
        <p class="small muted">불러온 이름은 가운데 글자가 0으로 가려져 있습니다. 불러온 뒤 [계획서 편집]에서 실명으로 고쳐 주세요. 학생 접속코드는 자동으로 만들어집니다.</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn-primary" id="seed">계획서 3개 불러오기</button><button class="btn" id="add-team">＋ 빈 팀 만들기</button></div>
        <p class="err" id="seed-err"></p>
      </div>`, 'dashboard');
    $('#seed').onclick = async () => {
      $('#seed').disabled = true;
      try { await importSeed(); toast('계획서를 불러왔습니다.'); route(); } catch (e) { $('#seed-err').textContent = friendlyError(e); $('#seed').disabled = false; }
    };
    $('#add-team').onclick = () => addTeam(0);
    return;
  }

  const today = todayStr();
  const maxNo = Math.max(...teams.map(t => t.sessions.length));
  const ref = teams.find(t => t.sessions.length === maxNo).sessions;
  const nowNo = (ref.find(s => s.date >= today) || ref[ref.length - 1] || {}).no;
  const st = (t, no) => t.logs[no]?.status || 'empty';

  let due = 0, done = 0, approved = 0, total = 0;
  const waiting = [], overdue = [];
  for (const t of teams) {
    for (const s of t.sessions) {
      const status = st(t, s.no);
      total++;
      if (status === 'approved') approved++;
      if (s.date <= today) {
        due++;
        if (DONE.includes(status)) done++;
        else if (s.date < today) overdue.push({ t, s, status });
      }
      if (status === 'submitted') waiting.push({ t, s });
    }
  }

  // 불러온 직후의 가려진 이름(김0현)은 학생 로그인과 맞지 않으므로 알려 준다.
  const masked = teams.flatMap(t => t.members.filter(m => m.name.includes('0')).map(m => ({ t, m })));

  const rows = teams.map(t => {
    const cells = [];
    for (let no = 1; no <= maxNo; no++) {
      const s = t.sessions.find(x => x.no === no);
      if (!s) { cells.push('<td class="cell muted">–</td>'); continue; }
      cells.push(`<td class="cell ${no === nowNo ? 'now' : ''}"><a href="#/team/${t.id}/s/${no}" title="${esc(s.plan)}">${badge(st(t, no), s.date)}${t.logs[no]?.feedback ? '<span class="dot-fb" title="피드백 있음"></span>' : ''}</a></td>`);
    }
    const submitted = t.sessions.filter(s => DONE.includes(st(t, s.no))).length;
    return `<tr>
      <td class="team-cell"><a href="#/team/${t.id}">${esc(t.name)}</a><div class="small muted">${esc(t.topic)}</div>
        <div class="small muted">${t.members.length}명 · 제출 ${submitted}/${t.sessions.length} · 예산 잔액 ${fmtWon(budgetOf(t).remaining)}</div></td>
      ${cells.join('')}</tr>`;
  }).join('');

  const queue = (items, render, emptyMsg) => items.length
    ? `<ul class="queue">${items.map(render).join('')}</ul>`
    : `<p class="muted small">${emptyMsg}</p>`;

  page(`
    <div class="page-head">
      <div><h1>차시 기록</h1><p class="muted small">오늘 ${fmtDate(today)} · 총 ${maxNo}차시 · 학생의 차시별 제출은 마감했습니다. 지난 기록을 확인하는 화면입니다.</p></div>
      <div class="actions">
        <button class="btn" id="csv">⬇ 전체 기록 CSV</button>
        <button class="btn" id="add-team">＋ 팀 추가</button>
      </div>
    </div>

    ${masked.length ? `<div class="feedback-box revise" style="margin-bottom:16px">
      <b>⚠ 이름이 가려진 팀원이 ${masked.length}명 있습니다 — 학생이 로그인할 수 없습니다</b>
      <div class="small" style="margin-top:4px">${masked.map(({ t, m }) => `${esc(t.name)} ${esc(m.sid)} <b>${esc(m.name)}</b>`).join(' · ')}</div>
      <div class="small" style="margin-top:6px">학생은 명단에 적힌 이름 그대로 입력해야 들어옵니다. 각 팀 <b>[계획서 편집]</b>에서 실명(과 실제 학번)으로 고쳐 주세요.</div>
    </div>` : ''}
    <div class="stats">
      <div class="stat"><div class="num">${teams.length}<small> 팀</small></div><div class="lbl">참여 학생 ${teams.reduce((n, t) => n + t.members.length, 0)}명</div></div>
      <div class="stat"><div class="num">${done}<small> / ${due}</small></div><div class="lbl">지금까지 도래한 차시 중 제출</div></div>
      <div class="stat ${waiting.length ? 'alert' : ''}"><div class="num">${waiting.length}</div><div class="lbl">확인 대기 중인 기록</div></div>
      <div class="stat ${overdue.length ? 'alert' : ''}"><div class="num">${overdue.length}</div><div class="lbl">기한 지난 미제출</div></div>
      <div class="stat"><div class="num">${approved}<small> / ${total}</small></div><div class="lbl">확인 완료</div></div>
    </div>

    <div class="section-title"><h2>팀별 차시 현황</h2>
      <div class="legend">
        <span class="badge st-empty">미작성</span><span class="badge st-draft">작성 중</span>
        <span class="badge st-submitted">제출됨</span><span class="badge st-revise">보완 요청</span>
        <span class="badge st-approved">확인 완료</span><span class="badge overdue">미제출</span>
        <span><span class="dot-fb"></span> 피드백 있음</span>
      </div>
    </div>
    <div class="table-scroll"><table class="matrix">
      <thead><tr><th>팀</th>${ref.map(s => `<th class="col ${s.no === nowNo ? 'now' : ''}">${s.no}차시<br><span class="small">${fmtDate(s.date)}</span></th>`).join('')}</tr></thead>
      <tbody>${rows}</tbody>
    </table></div>

    <div class="two-col" style="margin-top:24px">
      <div class="card"><h2 style="margin-bottom:8px">확인 대기 (${waiting.length})</h2>
        ${queue(waiting, ({ t, s }) => `<li><span><b>${esc(t.name)}</b> · ${s.no}차시 <span class="muted small">${fmtDate(s.date)}</span></span><a class="btn btn-sm" href="#/team/${t.id}/s/${s.no}">검토하기</a></li>`, '확인할 기록이 없습니다.')}
      </div>
      <div class="card"><h2 style="margin-bottom:8px">기한 지난 미제출 (${overdue.length})</h2>
        ${queue(overdue, ({ t, s, status }) => `<li><span><b>${esc(t.name)}</b> · ${s.no}차시 <span class="muted small">${fmtDate(s.date)} · ${STATUS[status].label}</span></span><a class="btn btn-sm" href="#/team/${t.id}/s/${s.no}">보기</a></li>`, '밀린 기록이 없습니다. 👍')}
      </div>
    </div>`, 'logs');

  $('#add-team').onclick = () => addTeam(teams.length);
  $('#csv').onclick = () => downloadCsv(teams);
}

async function addTeam(count) {
  const name = prompt('새 팀 이름을 입력하세요.');
  if (!name) return;
  const id = 't' + [...crypto.getRandomValues(new Uint8Array(4))].map(b => b.toString(16).padStart(2, '0')).join('');
  await setDoc(doc(db, 'teams', id), {
    name, topic: '', purpose: '', place: '', time: '월요일 7교시', leaderSid: '', caution: '',
    members: [], budget: [], sessions: makeSessions(), order: count + 1,
  });
  location.hash = `#/team/${id}/edit`;
}

function saveCsv(rows, filename) {
  const cell = v => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  saveFile('\ufeff' + rows.map(r => r.map(cell).join(',')).join('\r\n'), filename, 'text/csv;charset=utf-8');
}

function saveFile(content, filename, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function downloadCsv(teams) {
  const header = ['팀명', '주제', '차시', '날짜', '계획', '상태', '교사 출결', '참여자', '활동 내용', '개인별 역할·기여', '결과·산출물', '어려운 점·해결', '다음 차시 계획', '참고자료·출처', '교사 피드백', '제출 일시', '최종 수정'];
  const rows = [header];
  for (const t of teams) {
    const nameOf = sid => t.members.find(m => m.sid === sid)?.name || sid;
    for (const s of t.sessions) {
      const l = t.logs[s.no] || emptyLog();
      rows.push([
        t.name, t.topic, s.no, s.date, s.plan, STATUS[l.status].label,
        Object.entries(t.attendance?.[s.no]?.marks || {}).map(([sid, m]) => `${nameOf(sid)}:${m}`).join(', '),
        l.attendance.map(nameOf).join(', '), l.content,
        Object.entries(l.contributions || {}).filter(([, v]) => v).map(([sid, v]) => `${nameOf(sid)}: ${v}`).join('\n'),
        l.results, l.issues, l.nextPlan, l.references, l.feedback,
        l.submittedAt ? new Date(l.submittedAt).toLocaleString('ko-KR') : '',
        l.updatedAt ? `${new Date(l.updatedAt).toLocaleString('ko-KR')} (${l.updatedBy})` : '',
      ]);
    }
  }
  saveCsv(rows, `SLAT_활동기록_${todayStr()}.csv`);
}

// ---------- 팀 홈 (차시 목록) ----------

async function renderTeam(teamId) {
  const { team, logs, attendance } = await fetchTeam(teamId);
  const me = state.me;
  const myReport = me.role === 'student' ? await fetchReport(teamId, me.sid).catch(() => null) : null;
  const today = todayStr();
  const nowNo = (team.sessions.find(s => s.date >= today) || {}).no;
  const count = st => team.sessions.filter(s => logs[s.no].status === st).length;
  const n = team.sessions.length || 1;
  const leader = team.members.find(m => m.sid === team.leaderSid);

  const nameOf = sid => team.members.find(m => m.sid === sid)?.name || sid;
  const extra = (no, l) => {
    const marks = attendance[no]?.marks || {};
    let att = '';
    if (me.role === 'teacher') {
      const counts = ATT_MARKS.map(k => [k, Object.values(marks).filter(v => v === k).length]).filter(([, c]) => c);
      if (counts.length) att = `출결 ${counts.map(([k, c]) => `${k} ${c}`).join(' · ')}`;
    } else if (marks[me.sid]) {
      att = `내 출결: ${marks[me.sid]}`;
    }
    const who = l.assignee ? `✍ 작성 담당: ${esc(nameOf(l.assignee))}${l.assignee === me.sid ? ' (나)' : ''}` : '';
    return att || who ? `<div class="meta">${[who, att].filter(Boolean).join(' · ')}</div>` : '';
  };

  const cards = team.sessions.map(s => {
    const l = logs[s.no];
    const action = me.role === 'teacher'
      ? (l.status === 'submitted' ? '검토하기' : '보기')
      : (l.status === 'approved' ? '보기' : l.status === 'empty' ? '작성하기' : '이어서 작성');
    return `
      <a class="session ${s.no === nowNo ? 'is-now' : ''}" href="#/team/${team.id}/s/${s.no}">
        <div class="no"><b>${s.no}</b><span>${fmtDate(s.date)}</span></div>
        <div>
          <div class="plan">${esc(s.plan) || '<span class="muted">(계획 미입력)</span>'}</div>
          <div class="meta">${l.updatedAt ? `마지막 수정 ${fmtDateTime(l.updatedAt)} · ${esc(l.updatedBy)}` : s.date > today ? '예정된 차시' : '아직 기록이 없습니다'}</div>
          ${extra(s.no, l)}
          ${l.feedback ? `<div class="fb-line">💬 선생님: ${esc(l.feedback.length > 60 ? l.feedback.slice(0, 60) + '…' : l.feedback)}</div>` : ''}
        </div>
        <div class="right">${badge(l.status, s.date)}<span class="btn btn-sm">${action}</span></div>
      </a>`;
  }).join('');

  page(`
    <div class="card team-hero">
      ${me.role === 'teacher' ? `<div class="crumb"><a href="#/logs">차시 기록</a> › 팀</div>` : ''}
      <div class="page-head" style="margin-bottom:0">
        <div>
          <div class="muted small">${esc(team.name)} · ${esc(team.place)} · ${esc(team.time)}</div>
          <h1>${esc(team.topic || '(주제 미입력)')}</h1>
        </div>
        <div class="actions">
          <a class="btn" href="#/team/${team.id}/info">계획서 보기</a>
          <a class="btn" href="#/team/${team.id}/budget">예산</a>
          ${me.role === 'teacher' ? `<a class="btn" href="#/team/${team.id}/edit">계획서 편집</a>` : ''}
        </div>
      </div>
      <div class="chips">${team.members.map(m => `<span class="chip">${m.sid === team.leaderSid ? '👑 ' : ''}<b>${esc(m.name)}</b> ${esc(m.sid)}${m.role ? ` · ${esc(m.role)}` : ''}</span>`).join('')}</div>
      ${me.role === 'teacher' && team.members.length ? `<div class="small muted" style="margin-top:10px">👀 학생 화면 미리보기: ${team.members.map(m => `<a href="#/preview/${team.id}/${esc(m.sid)}">${esc(m.name)}</a>`).join(' · ')}</div>` : ''}
      <div class="progress-row">
        <div><div class="small muted">제출 ${team.sessions.filter(s => DONE.includes(logs[s.no].status)).length} / ${team.sessions.length}차시 · 확인 완료 ${count('approved')}</div>
          <div class="progress">
            <span style="width:${count('approved') / n * 100}%;background:var(--st-approved-fg)"></span>
            <span style="width:${count('submitted') / n * 100}%;background:var(--st-submitted-fg)"></span>
            <span style="width:${count('revise') / n * 100}%;background:var(--st-revise-fg)"></span>
            <span style="width:${count('draft') / n * 100}%;background:#e0b04a"></span>
          </div></div>
        ${leader ? `<div class="small muted">팀장 ${esc(leader.name)}</div>` : ''}
      </div>
    </div>
    ${team.caution ? `<div class="feedback-box" style="margin-top:16px">⚠ <b>활동 시 주의사항</b> — ${esc(team.caution)}</div>` : ''}
    ${myReport ? `<a class="session report-banner" href="#/team/${team.id}/report">
        <div class="no"><b>📝</b><span>개인</span></div>
        <div><div class="plan">최종 보고서 (개인별 작성)</div>
          <div class="meta">${myReport.status === 'revise' ? '선생님이 보완을 요청했습니다. 고친 뒤 다시 제출하세요.' : `탐구 이름·최종 목표와 질문 ${REPORT_QS.length}개에 각자 답을 써서 제출합니다.`}</div></div>
        <div class="right"><span class="badge ${STATUS[myReport.status].cls}">${STATUS[myReport.status].label}</span><span class="btn btn-sm">${myReport.status === 'approved' ? '보기' : myReport.status === 'empty' ? '작성하기' : '이어서 작성'}</span></div>
      </a>` : ''}
    <div class="section-title"><h2>차시별 활동 기록</h2><span class="muted small">매 차시가 끝나면 그날 한 활동을 기록하고 [제출]하세요.</span></div>
    <div class="session-list">${cards}</div>`, 'logs');
}

// ---------- 차시 기록 (작성·검토) ----------

async function renderLog(teamId, no, editMode = false) {
  const { team, logs, attendance } = await fetchTeam(teamId);
  const s = team.sessions.find(x => x.no === no);
  if (!s) throw new Error('차시를 찾을 수 없습니다.');
  const log = logs[no];
  const me = state.me;
  const isTeacher = me.role === 'teacher';
  const editable = isTeacher ? editMode : log.status !== 'approved';
  const nameOf = sid => team.members.find(m => m.sid === sid)?.name || sid;
  const prev = team.sessions.find(x => x.no === no - 1);
  const next = team.sessions.find(x => x.no === no + 1);
  const base = `#/team/${team.id}/s/${no}`;

  const planBox = `
    <div class="card plan-box">
      <div class="muted small">${s.no}차시 · ${fmtDate(s.date)}</div>
      <h3 style="margin:4px 0 10px">계획서상 활동</h3>
      <p>${esc(s.plan) || '<span class="muted">(없음)</span>'}</p>
      ${s.experiment ? `<h3>실험 계획</h3><div class="exp">${esc(s.experiment)}</div>` : ''}
      <div style="display:flex;justify-content:space-between;margin-top:16px;gap:8px">
        ${prev ? `<a class="btn btn-sm" href="#/team/${team.id}/s/${prev.no}">‹ ${prev.no}차시</a>` : '<span></span>'}
        ${next ? `<a class="btn btn-sm" href="#/team/${team.id}/s/${next.no}">${next.no}차시 ›</a>` : ''}
      </div>
    </div>`;

  const requested = log.status === 'revise';
  const feedback = log.feedback || log.assignee
    ? `<div class="feedback-box ${requested ? 'revise' : ''}">
         <b>💬 ${requested ? (log.content ? '선생님 보완 요청 — 고친 뒤 다시 제출해 주세요' : '선생님 작성 요청 — 이 차시 기록을 작성해 제출해 주세요') : '선생님 피드백'}</b>
         ${log.assignee ? `<div class="assignee">✍ 작성 담당: ${esc(nameOf(log.assignee))}${log.assignee === me.sid ? ' (나)' : ''}</div>` : ''}
         ${log.feedback ? `<div style="white-space:pre-wrap;margin-top:4px">${esc(log.feedback)}</div>` : ''}
         <span class="who">${fmtDateTime(log.feedbackAt)}</span></div>`
    : '';

  const head = `
    <div class="crumb"><a href="${isTeacher ? '#/logs' : `#/team/${team.id}`}">차시 기록</a> › ${isTeacher ? `<a href="#/team/${team.id}">${esc(team.name)}</a> › ` : ''}${isTeacher && editMode ? `<a href="${base}">${s.no}차시</a> › 직접 작성` : `${s.no}차시`}</div>
    <div class="page-head"><div><h1>${s.no}차시 활동 기록 ${badge(log.status, s.date)}</h1>
      <p class="muted small">${esc(team.name)} · ${fmtDate(s.date)} ${esc(team.time)}${log.updatedAt ? ` · 마지막 수정 ${fmtDateTime(log.updatedAt)} (${esc(log.updatedBy)})` : ''}</p></div></div>`;

  let main;
  if (editable) {
    main = `
      <form class="card" id="log-form">
        ${feedback}
        ${isTeacher ? '<p class="small muted" style="margin-top:0">✏ 선생님이 작성하는 중입니다. 수정자는 ‘담당 교사’로 기록됩니다.</p>' : ''}
        <div class="field"><label for="content">오늘 한 활동 <span class="hint">무엇을, 어떻게 했는지 적어 주세요</span></label>
          <textarea id="content" rows="10">${esc(log.content)}</textarea></div>
        <div class="form-actions">
          ${isTeacher
            ? `<span class="grow">저장만 하면 상태는 그대로 유지됩니다.</span>
               <a class="btn" href="${base}">취소</a>
               <button type="button" id="save">저장</button>
               <button type="submit" class="btn-primary">저장하고 제출 처리</button>`
            : `<span class="grow">${log.status === 'submitted' ? '이미 제출한 기록입니다. 고친 뒤 다시 제출할 수 있습니다.' : '임시저장은 팀원끼리 함께 볼 수 있고, 제출해야 선생님께 전달됩니다.'}</span>
               <button type="button" id="save">임시저장</button>
               <button type="submit" class="btn-primary">${DONE.includes(log.status) ? '다시 제출' : '제출하기'}</button>`}
        </div>
        <p class="err" id="log-err"></p>
      </form>`;
  } else {
    const contribs = team.members.map(m => log.contributions[m.sid] ? `${m.name}: ${log.contributions[m.sid]}` : '').filter(Boolean).join('\n');
    const written = log.content || log.results || log.attendance.length;
    const marks = attendance[no]?.marks || {};
    const cur = ['empty', 'draft'].includes(log.status) ? 'draft' : log.status;
    const statusBtn = (st, label, cls = '') => `<button type="button" class="${cls} ${cur === st ? 'current' : ''}" data-status="${st}">${label}</button>`;
    main = `
      <div>
        <div class="card">
          ${isTeacher ? '' : feedback}
          ${!isTeacher && log.status === 'approved' ? '<p class="muted small">✅ 선생님 확인이 끝난 기록입니다. 수정이 필요하면 선생님께 말씀드리세요.</p>' : ''}
          ${written ? `
            ${block('오늘 한 활동', log.content)}
            ${log.attendance.length ? block('참여자', log.attendance.map(nameOf).join(', ')) : ''}
            ${contribs ? block('개인별 역할·기여', contribs) : ''}
            ${log.results ? block('결과·산출물', log.results) : ''}
            ${log.issues ? block('어려웠던 점과 해결 방법', log.issues) : ''}
            ${log.nextPlan ? block('다음 차시 계획', log.nextPlan) : ''}
            ${log.references ? block('참고자료·출처', log.references) : ''}` : '<p class="muted">아직 작성된 내용이 없습니다.</p>'}
          ${log.history?.length ? `<details><summary class="small muted">변경 이력 (${log.history.length})</summary><ul class="history">${log.history.map(h => `<li>${fmtDateTime(h.at)} · ${esc(h.by)} · ${esc(h.action)}</li>`).join('')}</ul></details>` : ''}
        </div>
        ${isTeacher ? `
          <div class="card review-panel">
            <h2>교사 관리</h2>
            <p class="small muted">현재 상태: <b>${STATUS[log.status].label}</b> · 출결: ${Object.keys(marks).length
              ? ATT_MARKS.map(k => [k, Object.values(marks).filter(v => v === k).length]).filter(([, c]) => c).map(([k, c]) => `${k} ${c}`).join(', ')
              : '미입력'} <a href="#/attendance/${no}">출결 입력</a></p>
            <div class="field"><label for="fb">피드백·요청 메시지 <span class="hint">학생 화면에 그대로 보입니다</span></label>
              <textarea id="fb" rows="3" placeholder="잘한 점, 보완할 점, 작성해 올 내용 등을 적어 주세요.">${esc(log.feedback)}</textarea></div>
            <div class="field"><label for="assignee">작성 담당 학생 <span class="hint">요청할 때 지정하면 그 학생 화면에 표시</span></label>
              <select id="assignee"><option value="">팀 전체</option>${team.members.map(m => `<option value="${esc(m.sid)}" ${log.assignee === m.sid ? 'selected' : ''}>${esc(m.name)} (${esc(m.sid)})</option>`).join('')}</select></div>
            <div class="small muted" style="margin-bottom:6px">상태 변경 — 누르면 위 메시지·담당도 함께 저장됩니다</div>
            <div class="btns">
              ${statusBtn('draft', '미제출')}
              ${statusBtn('submitted', '제출됨')}
              ${statusBtn('revise', '↩ 학생에게 작성·보완 요청')}
              ${statusBtn('approved', '✅ 확인 완료', 'btn-primary')}
            </div>
            <p class="small muted">미제출·요청 상태에서는 학생이 고칠 수 있고, 확인 완료하면 학생 수정이 잠깁니다.</p>
            <div class="btns"><a class="btn" href="${base}/edit">✏ 선생님이 직접 작성·수정</a></div>
            <p class="err" id="rv-err"></p>
          </div>` : ''}
      </div>`;
  }

  page(`${head}<div class="log-layout">${planBox}${main}</div>`, 'logs');

  if (editable) {
    const form = $('#log-form');
    form.addEventListener('input', () => { state.dirty = true; });
    const collect = () => ({ content: $('#content').value.slice(0, 5000) });
    const save = async action => {
      $('#log-err').textContent = '';
      if (action === 'submit' && !$('#content').value.trim()) {
        $('#log-err').textContent = '‘오늘 한 활동’을 입력해야 제출할 수 있습니다.';
        $('#content').focus();
        return;
      }
      $$('#log-form button').forEach(b => { b.disabled = true; });
      try {
        await saveLog(team, no, action, collect(), log.rev);
        state.dirty = false;
        if (isTeacher) {
          toast(action === 'submit' ? '저장하고 제출 처리했습니다.' : '저장했습니다.');
          location.hash = base;
        } else {
          toast(action === 'submit' ? '제출했습니다. 선생님이 확인하면 여기에 표시돼요.' : '임시저장했습니다.');
          if (action === 'submit') location.hash = `#/team/${team.id}`;
          else route();
        }
      } catch (e) {
        $('#log-err').textContent = friendlyError(e);
        $$('#log-form button').forEach(b => { b.disabled = false; });
      }
    };
    $('#save').onclick = () => save('save');
    form.onsubmit = e => { e.preventDefault(); save('submit'); };
  }

  $$('[data-status]').forEach(btn => btn.onclick = async () => {
    const status = btn.dataset.status;
    const feedbackText = $('#fb').value.slice(0, 2000);
    if (status === 'revise' && !feedbackText.trim()) {
      $('#rv-err').textContent = '요청할 때는 무엇을 작성·보완할지 메시지를 적어 주세요.';
      $('#fb').focus();
      return;
    }
    $$('[data-status]').forEach(b => { b.disabled = true; });
    try {
      await setLogStatus(team.id, no, status, feedbackText, $('#assignee').value);
      toast({ approved: '확인 완료로 처리했습니다.', revise: '학생에게 요청했습니다.', submitted: '제출됨으로 바꿨습니다.', draft: '미제출로 바꿨습니다. 학생이 수정할 수 있습니다.' }[status]);
      const nextWaiting = status === 'approved' && team.sessions.find(x => x.no > no && logs[x.no].status === 'submitted');
      if (nextWaiting) location.hash = `#/team/${team.id}/s/${nextWaiting.no}`;
      else route();
    } catch (e) {
      $('#rv-err').textContent = friendlyError(e);
      $$('[data-status]').forEach(b => { b.disabled = false; });
    }
  });
}

// ---------- 최종 보고서 (개인별) ----------

// 질문 문항. k는 Firestore 필드 이름(firestore.rules의 reportKeys와 맞춰야 한다).
// example은 가상의 팀(주제: 환기 방법에 따른 교실 이산화탄소 농도 변화)이 쓴 작성 예시.
const REPORT_QS = [
  {
    k: 'motive',
    title: 'SLAT 활동에 참여하게 된 계기',
    guide: '‘친구가 하자고 해서’라고 쓰면 안 됩니다. 아래 네 가지 중 자기에게 맞는 것을 골라서 쓰세요.',
    frames: [
      '교과 연계: 통합과학 시간에 ~를 배웠는데 ~에서 흥미를 느껴서 탐구해 보고자 ~를 주제로 정했다.',
      '독서 연계: ~라는 책에서 ~에 대해 봤는데 흥미를 느껴서 탐구해 보고자 ~를 주제로 정했다.',
      '진로 연계: 관심 분야인 ~에서 ~ 기사를 봤는데 흥미를 느껴서 탐구해 보고자 ~를 주제로 정했다.',
      '실생활 연계: 평소 ~를 하다가 ~가 궁금했는데 탐구해 보고 싶어서 ~를 주제로 정했다.',
    ],
    example: '통합과학 시간에 세포 호흡을 하면 이산화탄소가 나온다는 것을 배웠다. 그때 선생님이 5교시에 교실이 답답하고 졸린 것도 이산화탄소 때문일 수 있다고 하셔서 흥미가 생겼다. 생각해 보니 우리 반은 겨울에 춥다고 창문을 거의 열지 않는데, 서른 명 가까운 사람이 한 교실에서 계속 숨을 쉬면 농도가 꽤 높아질 것 같았다. 집에 와서 찾아보니 실내 이산화탄소 농도에 권고 기준이 있다는 것도 알게 되었다. 그래서 우리 교실은 실제로 농도가 얼마나 되는지, 그리고 쉬는 시간 10분 동안 어떻게 환기해야 가장 빨리 낮아지는지 직접 재 보고 싶어서 ‘환기 방법에 따른 교실 이산화탄소 농도 변화’를 주제로 정했다.',
  },
  {
    k: 'activity',
    title: '어떠한 활동을 하였는가? 어떤 역할을 맡아서 어떠한 것을 탐구하였는가?',
    guide: '팀 전체가 한 일 말고 내가 한 일을 쓰세요. 무엇을 어떤 방법으로 몇 번 했는지 구체적으로 씁니다.',
    example: '나는 측정 장치를 만들고 데이터를 기록하는 역할을 맡았다. 먼저 아두이노에 이산화탄소 센서를 연결하고, 1분마다 농도를 재서 SD 카드에 저장하는 코드를 짰다. 처음에는 값이 화면에만 나오고 저장이 안 돼서 예제 코드를 찾아보면서 세 번 정도 고쳤다. 장치가 완성된 뒤에는 창문만 열었을 때, 앞뒤 문만 열었을 때, 창문과 문을 다 열었을 때로 조건을 나누고, 쉬는 시간 10분 동안 농도가 어떻게 변하는지 조건마다 3일씩 모두 9일 동안 쟀다. 비교하려고 아무것도 열지 않은 날도 하루 쟀다. 잰 값은 엑셀에 옮겨서 조건별로 평균을 내고 꺾은선 그래프로 그렸다. 보고서에서는 탐구 방법과 결과 부분을 내가 썼다.',
  },
  {
    k: 'sources',
    title: '탐구하면서 어떤 자료를 찾아보았는가? 그 자료를 어디에 활용하였는가?',
    guide: '책, 교과서, 기사, 영상, 설명서 등 실제로 본 자료의 이름을 쓰세요. ‘인터넷 검색’이라고만 쓰면 안 됩니다.',
    example: '먼저 통합과학 교과서의 세포 호흡 부분을 다시 읽고 사람이 많으면 이산화탄소가 왜 늘어나는지 정리해서 보고서의 탐구 배경에 썼다. 센서를 처음 써 봐서 제조사 설명서를 찾아 읽었는데, 전원을 켜고 바로 잰 값은 정확하지 않다고 되어 있어서 켜고 몇 분 지난 뒤부터 재는 것으로 방법을 바꿨다. 아두이노로 SD 카드에 저장하는 방법은 유튜브 강의 영상을 보고 따라 하면서 배웠다. 환경부 자료에서 실내 이산화탄소 권고 기준을 찾아서 우리 교실 값이 높은 편인지 판단하는 기준으로 썼다. 또 교실 환기에 대한 신문 기사를 읽었는데, 바람이 통하게 양쪽을 열어야 한다는 내용이 있어서 ‘창문과 문을 다 여는 조건’을 추가하게 되었다.',
  },
  {
    k: 'difficulty',
    title: 'SLAT를 진행하는 중 어려움은 없었는가? 있었다면 그것을 해결하기 위해 어떤 것을 해 봤는가?',
    guide: '‘어려웠지만 열심히 했다’라고 쓰면 안 됩니다. 어떤 문제가 있었는지, 왜 그랬는지, 그래서 무엇을 바꿨는지, 바꾼 뒤에 어떻게 됐는지를 쓰세요.',
    example: '가장 어려웠던 것은 같은 조건으로 쟀는데도 날마다 값이 많이 달라서 비교를 할 수 없었던 것이다. 처음에는 센서가 고장 난 줄 알고 다시 연결해 봤는데 똑같았다. 팀원들과 측정한 날의 상황을 하나씩 적어 보니, 쉬는 시간에 교실에 남아 있는 사람 수가 매번 달랐고 센서를 놓는 자리도 그때그때 달랐다. 그래서 센서를 교실 가운데 책상 위에 고정하고, 잴 때마다 교실에 남은 사람 수를 같이 적기로 했다. 사람 수가 너무 다른 날의 값은 빼고 다시 쟀다. 그렇게 한 뒤로는 같은 조건에서 값 차이가 줄어서 비교할 수 있었다. 또 체육 수업 때문에 교실이 비는 날이 있어서 계획보다 측정이 늦어졌는데, 점심시간에 한 번 더 재는 것으로 일정을 맞췄다.',
  },
  {
    k: 'teamwork',
    title: '팀원들과 화합을 이루어 프로젝트를 진행하기 위해서 노력한 것이 있는가?',
    guide: '‘사이좋게 지냈다’ 말고 실제로 한 행동을 쓰세요. 역할을 어떻게 나눴는지, 의견이 다를 때 어떻게 정했는지, 팀원을 어떻게 도왔는지 등.',
    example: '쉬는 시간마다 재야 해서 한 사람만 계속 하게 되면 불만이 생길 것 같았다. 그래서 요일별로 당번을 정하자고 내가 먼저 말했고, 당번표를 만들어 단체 대화방에 올렸다. 어떤 조건으로 잴지 의견이 달랐을 때는 말로만 하면 결론이 안 나서, 각자 생각한 방법으로 하루씩 재 보고 결과를 보고 정했다. 코딩을 어려워하는 팀원이 있어서 내가 짠 코드에 한 줄씩 설명을 적어 주었고, 나중에는 그 팀원도 혼자 장치를 켜고 값을 저장할 수 있게 되었다. 반대로 나는 그래프를 보기 좋게 만드는 것을 잘 못해서 그 부분은 다른 팀원에게 배웠다. 매 차시가 끝나면 5분 정도 모여서 다음 시간에 누가 무엇을 할지 정하고 헤어졌다.',
  },
  {
    k: 'insight',
    title: '탐구 결과 무엇을 알게 되었는가? 최종적으로 활동 결과물을 통해서 무엇을 느꼈는가?',
    guide: '알게 된 내용을 먼저 쓰세요(측정한 값이나 관찰한 것을 근거로). 느낀 점은 그 다음에 씁니다. ‘재미있었다’로 끝내면 안 됩니다.',
    example: '아무것도 열지 않으면 쉬는 시간에도 농도가 거의 내려가지 않았고, 창문만 열면 천천히 내려갔다. 창문과 문을 같이 열면 창문만 열 때보다 훨씬 빨리 내려간다는 것을 그래프로 확인했다. 바람이 들어오는 곳과 나가는 곳이 둘 다 있어야 공기가 잘 바뀐다는 것을 알게 되었다. 환기하면 좋다는 건 원래 알았지만 직접 잰 숫자로 보니까 확실히 믿게 되었고, 반 친구들에게 쉬는 시간에 문도 같이 열자고 설명할 수 있었다. 그리고 조건을 똑같이 맞추지 않으면 결과를 비교할 수 없다는 것을 실험하면서 알게 되었다. 교과서에서 변인 통제를 배울 때는 당연한 말 같았는데 직접 해 보니 제일 어려운 부분이었다. 다만 9일밖에 재지 못해서 날씨나 바람의 영향은 확인하지 못한 것이 아쉽다.',
  },
  {
    k: 'poster',
    title: '활동 결과물에 대해서 발표나 전시를 할 계획이 있는가?',
    guide: 'B4 1장짜리 포스터를 만듭니다. 포스터에 무엇을 넣을지, 내가 맡을 부분은 무엇인지 쓰세요.',
    example: 'B4 1장 포스터로 만들어서 복도 게시판에 붙일 계획이다. 제목은 ‘쉬는 시간, 문도 같이 열어야 하는 이유’로 정했다. 왼쪽에는 탐구하게 된 계기와 측정 방법을 장치 사진과 함께 넣고, 가운데에는 조건별 농도 변화 그래프를 가장 크게 넣는다. 오른쪽에는 결론과 우리가 제안하는 환기 방법을 넣는다. 글이 많으면 아무도 안 읽을 것 같아서 그래프와 사진 위주로 만들기로 했다. 나는 그래프를 맡고 다른 팀원이 디자인과 글을 맡아서 마지막 차시까지 완성하기로 했다. 포스터를 붙인 뒤에는 우리 반에서 3분 정도 발표도 할 예정이다.',
  },
  {
    k: 'future',
    title: '이번 활동을 통해서 앞으로(2학년, 3학년 중) 추가적으로 탐구해 보고 싶은 것이 있는가?',
    guide: '이번에 해결하지 못한 것이나 활동하다가 새로 궁금해진 것을 쓰세요.',
    example: '이번에는 이산화탄소만 쟀는데, 창문을 열면 바깥 미세먼지가 들어오지 않을까 하는 궁금증이 생겼다. 2학년 때는 미세먼지 센서를 추가해서 이산화탄소와 미세먼지를 같이 재고, 미세먼지가 많은 날에는 언제 얼마나 환기하는 것이 좋은지 탐구해 보고 싶다. 이번에 날씨와 바람의 영향을 확인하지 못했기 때문에 측정 기간도 한 달 정도로 늘리고 싶다. 또 농도가 기준보다 높아지면 소리나 불빛으로 알려 주는 장치를 만들어서 교실에 두고, 실제로 환기 횟수가 늘어나는지도 확인해 보고 싶다. 그러려면 정보 시간에 배우는 프로그래밍을 더 공부해야 할 것 같다.',
  },
];
// 번호 붙은 질문보다 먼저 쓰는 팀 공통 항목. 팀원끼리 똑같이 써야 한다(교사 화면에서 다르면 표시).
const REPORT_COMMON = [
  {
    k: 'title',
    title: '이번 SLAT 탐구의 이름',
    guide: '우리 팀이 한 탐구에 이름을 붙이세요. 팀원끼리 상의해서 정하고, 팀원 모두 똑같이 써야 합니다.',
    example: '환기 방법에 따른 교실 이산화탄소 농도 변화 탐구',
    short: true,
  },
  {
    k: 'goal',
    title: '이 프로젝트의 최종 목표',
    guide: '이 프로젝트에서 최종적으로 무엇을 알아내거나 만들려고 했는지 쓰세요. 이것도 팀원 모두 똑같이 써야 합니다.',
    example: '환기 방법에 따라 교실의 이산화탄소 농도가 낮아지는 속도가 어떻게 다른지 직접 측정하고, 쉬는 시간 10분 안에 농도를 가장 빨리 낮출 수 있는 환기 방법을 찾아서 우리 반에 제안한다.',
  },
];
// 저장·검사·내보내기에 쓰는 전체 항목. label은 화면과 CSV에 보이는 제목.
const REPORT_FIELDS = [
  ...REPORT_COMMON.map(q => ({ ...q, common: true, label: q.title })),
  ...REPORT_QS.map((q, i) => ({ ...q, label: `${i + 1}. ${q.title}` })),
];
const REPORT_MAX = 3000;

const emptyReport = () => ({
  status: 'empty', feedback: '',
  ...Object.fromEntries(REPORT_FIELDS.map(q => [q.k, ''])),
});

async function fetchReport(teamId, sid) {
  const snap = await getDoc(doc(db, 'teams', teamId, 'reports', sid));
  return { ...emptyReport(), ...(snap.exists() ? snap.data() : {}) };
}

// 팀의 모든 보고서. 새 보안 규칙이 아직 배포되지 않았으면 null.
async function fetchReports(teamId) {
  try {
    const out = {};
    (await getDocs(collection(db, 'teams', teamId, 'reports'))).forEach(d => { out[d.id] = { ...emptyReport(), ...d.data() }; });
    return out;
  } catch (e) {
    if (e.code === 'permission-denied') return null;
    throw e;
  }
}

const RULES_NOTICE = '최종 보고서 기능은 새 보안 규칙이 배포되어야 쓸 수 있습니다.';

// 인쇄 용지 설정. 다른 화면으로 가면 route()가 지운다.
function setPrintPage(css) {
  document.getElementById('poster-page-style')?.remove();
  const el = document.createElement('style');
  el.id = 'poster-page-style';
  el.textContent = `@page { ${css} }`;
  document.head.appendChild(el);
}
const REPORT_PAGE = 'size: A4; margin: 15mm 16mm 14mm;';

// 개인별 최종 보고서 한 부(문서 형식). 화면에서는 종이 모양으로, 인쇄하면 학생마다 새 쪽에서 시작한다.
function reportSheet(team, m, r) {
  const paras = t => t.trim().split(/\n+/).map(x => `<p>${esc(x.trim())}</p>`).join('');
  const val = k => (r[k] || '').trim();
  return `
    <article class="report-sheet rdoc">
      <header class="rdoc-head">
        <div class="rdoc-kicker">SLAT 학교주도활동 · 주제 탐구 프로젝트</div>
        <h1>개인별 최종 보고서</h1>
      </header>
      <table class="rdoc-info">
        <tr><th>탐구 이름</th><td colspan="3" class="strong">${esc(val('title') || team.topic || '')}</td></tr>
        <tr><th>팀명</th><td>${esc(team.name)}</td><th>학번 · 이름</th><td><b>${esc(m.sid)} ${esc(m.name)}</b>${m.role ? ` <span class="rdoc-role">(${esc(m.role)})</span>` : ''}</td></tr>
        <tr><th>최종 목표</th><td colspan="3">${val('goal') ? paras(val('goal')) : '<span class="rdoc-empty">작성 안 됨</span>'}</td></tr>
      </table>
      ${REPORT_QS.map((q, i) => `
        <section class="rdoc-q">
          <h2><span>${i + 1}</span>${esc(q.title)}</h2>
          <div class="rdoc-a">${val(q.k) ? paras(val(q.k)) : '<p class="rdoc-empty">작성 안 됨</p>'}</div>
        </section>`).join('')}
      <footer class="rdoc-foot">
        <span>${r.submittedAt ? `제출 ${new Date(r.submittedAt).toLocaleDateString('ko-KR')}` : '제출 전'} <span class="badge ${STATUS[r.status].cls} no-print">${STATUS[r.status].label}</span></span>
        <span>담당 교사 확인 <i></i></span>
      </footer>
    </article>`;
}

async function renderReport(teamId, sid) {
  const { team, logs } = await fetchTeam(teamId);
  const me = state.me;
  const isTeacher = me.role === 'teacher';
  const m = team.members.find(x => x.sid === sid);
  if (!m) throw new Error('팀원을 찾을 수 없습니다.');
  let r;
  try {
    r = await fetchReport(teamId, sid);
  } catch (e) {
    if (e.code !== 'permission-denied') throw e;
    return page(`<div class="card"><h2>아직 준비 중입니다</h2><p>${RULES_NOTICE}${isTeacher ? ' README의 [보안 규칙 배포]를 참고해 <code>firestore.rules</code>를 배포해 주세요.' : ' 선생님께 알려 주세요.'}</p></div>`, isTeacher ? 'reports' : 'report');
  }
  const ref = doc(db, 'teams', teamId, 'reports', sid);
  const requested = r.status === 'revise';
  const feedback = r.feedback
    ? `<div class="feedback-box ${requested ? 'revise' : ''}"><b>💬 ${requested ? '선생님 보완 요청 — 고친 뒤 다시 제출해 주세요' : '선생님 피드백'}</b>
         <div style="white-space:pre-wrap;margin-top:4px">${esc(r.feedback)}</div><span class="who">${fmtDateTime(r.feedbackAt)}</span></div>`
    : '';

  if (isTeacher) {
    setPrintPage(REPORT_PAGE);
    page(`
      <div class="crumb no-print"><a href="#/reports">최종 보고서</a> › ${esc(team.name)} › ${esc(m.name)}</div>
      <div class="page-head no-print"><h1>최종 보고서</h1>
        <div class="actions"><a class="btn" href="#/seteuk/${team.id}/${esc(m.sid)}">세특 쓰기</a><button class="btn" onclick="window.print()">🖨 인쇄</button></div></div>
      ${reportSheet(team, m, r)}
      <div class="card review-panel no-print">
        <h2>교사 확인</h2>
        <div class="field" style="margin-top:12px"><label for="fb">피드백·보완 요청 메시지 <span class="hint">학생 화면에 그대로 보입니다</span></label>
          <textarea id="fb" rows="3" placeholder="예: 3번에서 어떤 방법으로 해결했는지 더 구체적으로 써 주세요.">${esc(r.feedback)}</textarea></div>
        <div class="btns">
          ${[['draft', '미제출'], ['submitted', '제출됨'], ['revise', '↩ 보완 요청'], ['approved', '✅ 확인 완료']].map(([st, label]) =>
            `<button type="button" class="${st === 'approved' ? 'btn-primary' : ''} ${(r.status === 'empty' ? 'draft' : r.status) === st ? 'current' : ''}" data-rstatus="${st}">${label}</button>`).join('')}
        </div>
        <p class="small muted">확인 완료하면 학생이 더 고칠 수 없습니다. 보완 요청·미제출 상태에서는 학생이 고쳐 다시 제출할 수 있습니다.</p>
        <p class="err" id="rv-err"></p>
      </div>`, 'reports');
    $$('[data-rstatus]').forEach(btn => btn.onclick = async () => {
      const status = btn.dataset.rstatus;
      const text = $('#fb').value.slice(0, 2000);
      if (status === 'revise' && !text.trim()) {
        $('#rv-err').textContent = '보완 요청할 때는 무엇을 고칠지 메시지를 적어 주세요.';
        $('#fb').focus();
        return;
      }
      $$('[data-rstatus]').forEach(b => { b.disabled = true; });
      try {
        await setDoc(ref, { status, feedback: text, feedbackAt: new Date().toISOString() }, { merge: true });
        toast('저장했습니다.');
        route();
      } catch (e) {
        $('#rv-err').textContent = friendlyError(e);
        $$('[data-rstatus]').forEach(b => { b.disabled = false; });
      }
    });
    return;
  }

  if (r.status === 'approved') {
    return page(`
      <div class="page-head"><div><h1>최종 보고서</h1><p class="muted small">✅ 선생님 확인이 끝났습니다. 수정이 필요하면 선생님께 말씀드리세요.</p></div></div>
      ${feedback}${reportSheet(team, m, r)}`, 'report');
  }

  // 휴대폰에서 쓰다가 탭이 닫혀도 잃지 않도록 입력 중인 내용을 이 기기에 보관한다.
  // 서버 기록이 그 사이에 바뀌었으면(다른 기기에서 저장) 보관분은 버린다.
  const draftKey = `slat-report:${teamId}:${sid}`;
  const base = r.updatedAt || '';
  let restored = false;
  try {
    const loc = me.preview ? null : JSON.parse(localStorage.getItem(draftKey) || 'null');
    if (loc && loc.base === base) {
      for (const q of REPORT_FIELDS) {
        if (typeof loc[q.k] === 'string' && loc[q.k] !== r[q.k]) { r[q.k] = loc[q.k]; restored = true; }
      }
    } else if (loc) localStorage.removeItem(draftKey);
  } catch { /* 저장소를 못 쓰는 브라우저에서는 보관 없이 진행 */ }

  const written = team.sessions.filter(s => (logs[s.no].content || '').trim());
  page(`
    <div class="page-head"><div><h1>최종 보고서 <span class="badge ${STATUS[r.status].cls}">${STATUS[r.status].label}</span></h1>
      <p class="muted small">${esc(m.name)} · ${esc(team.name)} · 팀별이 아니라 <b>각자</b> 씁니다. 다른 팀원은 볼 수 없습니다.</p></div></div>
    ${feedback}
    <div class="card report-tips">
      <b>쓰기 전에 읽어 보세요</b>
      <ul>
        <li>무엇을, 어떻게, 몇 번 했는지 <b>구체적으로</b> 씁니다.</li>
        <li>팀이 한 일이 아니라 <b>내가 한 일</b>을 씁니다.</li>
        <li><b>탐구 이름</b>과 <b>최종 목표</b>는 팀원끼리 상의해서 모두 똑같이 씁니다. 나머지는 각자 씁니다.</li>
        <li>질문 아래 [작성 예시]는 다른 주제로 쓴 것입니다. 베끼지 말고 참고만 하세요.</li>
      </ul>
      ${restored ? '<p class="restored">저장하지 않고 닫았던 내용을 불러왔습니다. [임시저장]을 눌러야 저장됩니다.</p>' : ''}
      ${written.length ? `<details><summary>우리 팀 차시 기록 다시 보기 (${written.length}개)</summary>
        ${written.map(s => `<div class="readonly-block" style="margin:10px 0 0"><h3>${s.no}차시 · ${fmtDate(s.date)} · ${esc(s.plan)}</h3><div>${esc(logs[s.no].content)}</div></div>`).join('')}</details>` : ''}
    </div>
    <form class="card" id="report-form">
      ${REPORT_FIELDS.map(q => `
        <div class="field report-q ${q.common ? 'report-common' : ''}">
          <label for="r-${q.k}">${esc(q.label)}${q.common ? ' <span class="badge st-submitted">팀원 동일</span>' : ''}</label>
          <p class="guide">${esc(q.guide)}</p>
          ${q.frames ? `<ul class="frames">${q.frames.map(f => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
          ${q.short
            ? `<input type="text" id="r-${q.k}" maxlength="100" value="${esc(r[q.k])}">`
            : `<textarea id="r-${q.k}" rows="${q.common ? 3 : 6}" maxlength="${REPORT_MAX}">${esc(r[q.k])}</textarea>`}
          <div class="report-under"><details><summary>작성 예시 보기</summary><div class="example">${esc(q.example)}</div></details><span class="count" data-count="${q.k}"></span></div>
        </div>`).join('')}
      <div class="form-actions">
        <span class="grow">${r.status === 'submitted' ? '이미 제출했습니다. 고친 뒤 다시 제출할 수 있습니다.' : '임시저장해 두고 나중에 이어 쓸 수 있습니다. 제출해야 선생님께 전달됩니다.'}</span>
        <button type="button" id="r-save">임시저장</button>
        <button type="submit" class="btn-primary">${DONE.includes(r.status) ? '다시 제출' : '제출하기'}</button>
      </div>
      <p class="err" id="r-err"></p>
    </form>`, 'report');

  const form = $('#report-form');
  const count = () => REPORT_FIELDS.forEach(q => { $(`[data-count="${q.k}"]`).textContent = `${$(`#r-${q.k}`).value.trim().length}자`; });
  count();
  const read = () => Object.fromEntries(REPORT_FIELDS.map(q => [q.k, $(`#r-${q.k}`).value.slice(0, REPORT_MAX)]));
  if (restored) state.dirty = true;
  form.addEventListener('input', () => {
    state.dirty = true;
    count();
    if (me.preview) return;
    try { localStorage.setItem(draftKey, JSON.stringify({ base, ...read() })); } catch { /* 무시 */ }
  });
  const save = async submit => {
    $('#r-err').textContent = '';
    const fields = read();
    if (submit) {
      const miss = REPORT_FIELDS.find(q => !fields[q.k].trim());
      if (miss) {
        $('#r-err').textContent = `‘${miss.common ? miss.title : `${miss.label.split('.')[0]}번 질문`}’을(를) 써야 제출할 수 있습니다. (지금까지 쓴 내용은 [임시저장]으로 보관하세요.)`;
        $(`#r-${miss.k}`).focus();
        return;
      }
    }
    if (me.preview) { $('#r-err').textContent = PREVIEW_BLOCK; return; }
    $$('#report-form button').forEach(b => { b.disabled = true; });
    try {
      const now = new Date().toISOString();
      await setDoc(ref, {
        ...fields,
        status: submit ? 'submitted' : ['empty', 'draft'].includes(r.status) ? 'draft' : r.status,
        updatedAt: now,
        ...(submit ? { submittedAt: now } : {}),
      }, { merge: true });
      state.dirty = false;
      try { localStorage.removeItem(draftKey); } catch { /* 무시 */ }
      toast(submit ? '제출했습니다. 선생님이 확인하면 여기에 표시됩니다.' : '임시저장했습니다.');
      route();
      if (submit) window.scrollTo(0, 0);
    } catch (e) {
      $('#r-err').textContent = e.code === 'permission-denied' ? `저장하지 못했습니다. ${RULES_NOTICE} 내용을 복사해 두고 선생님께 알려 주세요.` : friendlyError(e);
      $$('#report-form button').forEach(b => { b.disabled = false; });
    }
  };
  $('#r-save').onclick = () => save(false);
  form.onsubmit = e => { e.preventDefault(); save(true); };
}

// 교사: 전체 현황 / 모아 보기(인쇄용)
async function renderReports(showAll, onlyTeam) {
  const teams = (await getDocs(collection(db, 'teams'))).docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
  let blocked = false;
  await Promise.all(teams.map(async t => {
    t.reports = await fetchReports(t.id);
    if (!t.reports) { blocked = true; t.reports = {}; }
  }));
  if (blocked) {
    return page(`<div class="card"><h2>보안 규칙 배포 필요</h2><p>${RULES_NOTICE} 저장소의 <code>firestore.rules</code>를 배포하거나(<code>npx firebase-tools deploy --only firestore:rules</code>), 파일 내용을 Firebase 콘솔 <b>Firestore → 규칙</b>에 붙여 넣고 [게시]해 주세요.</p></div>`, 'reports');
  }
  const all = teams.flatMap(t => t.members.map(m => ({ t, m, r: t.reports[m.sid] || emptyReport() })));
  const n = st => all.filter(x => x.r.status === st).length;
  const len = r => REPORT_FIELDS.reduce((s, q) => s + (r[q.k] || '').trim().length, 0);

  // 탐구 이름·최종 목표는 팀원끼리 같아야 한다. 쓴 내용을 모아 보여 주고 서로 다르면 알린다.
  const commonBox = t => {
    const rows = REPORT_COMMON.map(q => {
      const groups = new Map();
      for (const m of t.members) {
        const v = (t.reports[m.sid]?.[q.k] || '').trim().replace(/\s+/g, ' ');
        if (v) groups.set(v, [...(groups.get(v) || []), m.name]);
      }
      return { q, groups: [...groups] };
    }).filter(x => x.groups.length);
    if (!rows.length) return '';
    const differ = rows.some(x => x.groups.length > 1);
    return `<div class="feedback-box ${differ ? 'revise' : ''}" style="margin-bottom:10px">
      ${differ ? '<b>⚠ 팀원끼리 다르게 쓴 항목이 있습니다</b>' : ''}
      ${rows.map(({ q, groups }) => `<div class="small" style="margin-top:4px"><b>${esc(q.title)}</b>${groups.length > 1
        ? `<ul style="margin:2px 0 0;padding-left:18px">${groups.map(([v, names]) => `<li>${esc(v)} <span class="muted">(${esc(names.join(', '))})</span></li>`).join('')}</ul>`
        : `: ${esc(groups[0][0])}`}</div>`).join('')}
    </div>`;
  };

  if (showAll) {
    const written = all.filter(x => x.r.status !== 'empty');
    const shown = written.filter(x => !onlyTeam || x.t.id === onlyTeam);
    const tab = (id, label, n) => `<a href="#/reports/all${id ? `/${id}` : ''}" class="${(onlyTeam || '') === id ? 'active' : ''}">${esc(label)}<small>${n}명</small></a>`;
    setPrintPage(REPORT_PAGE);
    page(`
      <div class="crumb no-print"><a href="#/reports">최종 보고서</a> › 모아 보기</div>
      <div class="page-head no-print"><div><h1>개인별 최종 보고서</h1><p class="muted small">작성된 보고서 ${shown.length}부 · A4로 인쇄되며 학생마다 새 쪽에서 시작합니다. PDF로 저장하려면 인쇄 창에서 ‘PDF로 저장’을 고르세요.</p></div>
        <div class="actions"><button class="btn-primary" onclick="window.print()">🖨 인쇄 / PDF 저장</button></div></div>
      <div class="session-tabs no-print">${tab('', '전체', written.length)}${teams.map(t => tab(t.id, t.name, written.filter(x => x.t.id === t.id).length)).join('')}</div>
      ${shown.map(x => reportSheet(x.t, x.m, x.r)).join('') || '<div class="card muted">아직 작성된 보고서가 없습니다.</div>'}`, 'reports');
    return;
  }

  page(`
    <div class="page-head">
      <div><h1>최종 보고서</h1><p class="muted small">학생이 개인별로 작성합니다. 이름을 누르면 내용을 보고 확인·보완 요청할 수 있습니다.</p></div>
      <div class="actions"><a class="btn" href="#/poster-guide">포스터 가이드 (A4 양식)</a><a class="btn" href="#/reports/all">모아 보기 · 인쇄</a><button class="btn" id="r-csv">⬇ 보고서 CSV</button></div>
    </div>
    <div class="stats">
      <div class="stat"><div class="num">${n('submitted') + n('approved') + n('revise')}<small> / ${all.length}</small></div><div class="lbl">제출한 학생</div></div>
      <div class="stat ${n('submitted') ? 'alert' : ''}"><div class="num">${n('submitted')}</div><div class="lbl">확인 대기</div></div>
      <div class="stat"><div class="num">${n('draft')}</div><div class="lbl">작성 중</div></div>
      <div class="stat ${n('empty') ? 'alert' : ''}"><div class="num">${n('empty')}</div><div class="lbl">미작성</div></div>
      <div class="stat"><div class="num">${n('approved')}</div><div class="lbl">확인 완료</div></div>
    </div>
    ${teams.map(t => `
      <div class="section-title"><h2>${esc(t.name)}</h2><span class="muted small">${esc(t.topic)} · <a href="#/reports/all/${t.id}">보고서 모아 인쇄</a> · <a href="#/team/${t.id}/poster">포스터 보기 · 인쇄</a></span></div>
      ${commonBox(t)}
      <div class="table-scroll"><table>
        <thead><tr><th>학생</th><th>상태</th><th class="num">분량</th><th>제출</th><th>피드백</th><th></th></tr></thead>
        <tbody>${t.members.map(m => {
          const r = t.reports[m.sid] || emptyReport();
          return `<tr>
            <td><a href="#/team/${t.id}/report/${esc(m.sid)}"><b>${esc(m.name)}</b></a> <span class="small muted">${esc(m.sid)}</span></td>
            <td><span class="badge ${STATUS[r.status].cls}">${STATUS[r.status].label}</span></td>
            <td class="num">${len(r) ? `${len(r).toLocaleString('ko-KR')}자 · ${REPORT_FIELDS.filter(q => (r[q.k] || '').trim()).length}/${REPORT_FIELDS.length}항목` : ''}</td>
            <td class="small">${fmtDateTime(r.submittedAt)}</td>
            <td class="small">${esc((r.feedback || '').slice(0, 40))}${(r.feedback || '').length > 40 ? '…' : ''}</td>
            <td><a class="btn btn-sm" href="#/team/${t.id}/report/${esc(m.sid)}">${r.status === 'submitted' ? '검토하기' : '보기'}</a></td>
          </tr>`;
        }).join('') || '<tr><td class="muted">팀원이 없습니다.</td></tr>'}</tbody>
      </table></div>`).join('')}`, 'reports');

  $('#r-csv').onclick = () => saveCsv([
    ['팀명', '주제', '학번', '이름', '상태', ...REPORT_FIELDS.map(q => q.label), '교사 피드백', '제출 일시'],
    ...all.map(({ t, m, r }) => [t.name, t.topic, m.sid, m.name, STATUS[r.status].label, ...REPORT_FIELDS.map(q => r[q.k]), r.feedback,
      r.submittedAt ? new Date(r.submittedAt).toLocaleString('ko-KR') : '']),
  ], `SLAT_최종보고서_${todayStr()}.csv`);
}

// ---------- 포스터 (팀별, B4 1장, 학술 포스터 형식) ----------
// 학회 포스터 발표처럼 요약·서론·방법·결과·결론 순서로 쓴다. 팀원이 함께 글과 사진을 넣으면 정해진 판형으로 배치된다.
// 글은 teams/{teamId}/poster/main 한 문서에, 사진은 줄여서 poster/photo-{자리} 문서에 하나씩 저장한다.

const POSTER_THEMES = [
  { k: 'navy', name: '남색', c: '#1b3463', s: '#eaeef6' },
  { k: 'green', name: '초록', c: '#234f43', s: '#e8f0ed' },
  { k: 'wine', name: '자주', c: '#6d2233', s: '#f5e9ec' },
  { k: 'teal', name: '청록', c: '#0f5563', s: '#e6f1f3' },
  { k: 'dark', name: '먹색', c: '#26292f', s: '#ecedf0' },
];
const POSTER_LAYOUTS = [
  { k: 'port', name: '세로 2단', cls: '' },
  { k: 'port3', name: '세로 3단', cls: 'c3' },
  { k: 'land', name: '가로 4단', cls: 'land c4' },
];
// from: 최종 보고서에서 가져올 수 있는 항목. rec: 권장 글자 수. figs: 넣을 수 있는 그림 자리.
const POSTER_SECS = [
  { k: 'motive', starter: '~ 수업(책, 기사)에서 ~을 접하고 ~이 궁금해졌다. 그러나 ~에 대해서는 알려진 바를 찾기 어려웠다. 이에 본 탐구의 목적은 ~을 밝히는 것이다.', title: '탐구 동기 및 목적', from: 'motive', rec: [250, 450],
    guide: '어떤 수업·책·경험에서 궁금증이 생겼는지 쓰고, 마지막 문장에 “본 탐구의 목적은 ~이다”처럼 무엇을 밝히려 했는지 분명히 씁니다.' },
  { k: 'theory', starter: '~(이)란 ~을 말한다. ~에 따르면 ~이다. 가설: ~하면 ~할 것이다.', title: '이론적 배경', rec: [200, 450], figs: [['theory', '원리를 설명하는 그림']],
    guide: '탐구에 필요한 개념·원리·공식을 정리합니다. 교과서나 자료에서 찾은 내용은 출처를 밝힙니다. 탐구 문제나 가설이 있으면 여기에 씁니다.' },
  { k: 'method', starter: '준비물: ~. 조작 변인: ~. 통제 변인: ~. 측정한 것: ~. 절차: 먼저 ~하였다. 다음으로 ~하였다. 각 조건을 ~회 반복하였다.', title: '탐구 방법', from: 'activity', rec: [350, 650], figs: [['method', '실험 장치·회로·제작 과정 사진']],
    guide: '다른 사람이 보고 똑같이 따라 할 수 있을 만큼 씁니다. 준비물, 바꾼 조건(조작 변인)과 같게 유지한 조건(통제 변인), 측정한 것, 순서, 반복 횟수를 넣습니다.' },
  { k: 'result', starter: '그림 2와 같이 ~ 조건에서 ~은 ~에서 ~(으)로 변하였다. ~ 조건이 ~ 조건보다 ~만큼 컸다.', title: '탐구 결과', rec: [350, 650], figs: [['result', '결과 그래프나 표'], ['resultb', '두 번째 그래프·결과물 사진']],
    guide: '측정값과 관찰한 사실을 수치와 함께 씁니다. 그래프나 표는 꼭 넣고, 글에서 “그림 2와 같이”처럼 그림 번호로 가리킵니다. 생각이나 해석은 다음 칸에 씁니다.' },
  { k: 'conclusion', starter: '~한 결과 가설은 지지되었다(지지되지 않았다). 이는 ~ 때문으로 해석된다. 따라서 ~라고 할 수 있다.', title: '결론 및 논의', from: 'insight', rec: [250, 500], key: true,
    guide: '결과가 뜻하는 바를 씁니다. 왜 그런 결과가 나왔는지 원리로 설명하고, 처음 세운 목적이나 가설에 답합니다.' },
  { k: 'difficulty', starter: '처음에는 ~한 문제가 있었다. 원인은 ~이었고 ~하여 해결하였다. 다만 ~은 확인하지 못한 한계가 있다.', title: '탐구의 어려움과 한계', from: 'difficulty', rec: [200, 400],
    guide: '진행하면서 부딪힌 문제와 해결한 방법을 쓰고, 끝까지 해결하지 못해 결과를 해석할 때 주의할 점(한계)도 씁니다.' },
  { k: 'insight', starter: '이번 탐구를 통해 ~을 알게 되었다. 후속 탐구로 ~을 조사하고자 한다.', title: '느낀 점 및 후속 탐구', from: 'future', rec: [200, 400],
    guide: '이번 탐구로 배운 점과, 이어서 탐구해 보고 싶은 주제를 구체적으로 씁니다.' },
];
const POSTER_FIGS = POSTER_SECS.flatMap(q => (q.figs || []).map(([slot, hint]) => ({ slot, hint, sec: q.k })));
const POSTER_TEXT_MAX = 2000;
const posterDefaults = team => ({
  title: team.topic || '', sub: '', affil: '', abstract: '', theme: 'navy', layout: 'port3', sources: '',
  ...Object.fromEntries(POSTER_SECS.map(q => [`t_${q.k}`, ''])),
  ...Object.fromEntries(POSTER_FIGS.map(f => [`c_${f.slot}`, ''])),
});

// {main, photos} 또는 새 보안 규칙이 아직 없으면 null
async function fetchPoster(teamId) {
  try {
    const out = { main: {}, photos: {} };
    (await getDocs(collection(db, 'teams', teamId, 'poster'))).forEach(d => {
      if (d.id === 'main') out.main = d.data();
      else if (d.id.startsWith('photo-')) out.photos[d.id.slice(6)] = d.data().data;
    });
    return out;
  } catch (e) {
    if (e.code === 'permission-denied') return null;
    throw e;
  }
}

// 사진을 Firestore 문서 하나(1MB)에 들어가도록 줄여서 JPEG data URL로 만든다.
async function shrinkPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = () => rej(new Error('이 사진은 열 수 없습니다. JPG나 PNG 파일로 다시 올려 주세요.'));
      im.src = url;
    });
    for (const [side, q] of [[1500, 0.85], [1300, 0.8], [1100, 0.75], [900, 0.7], [700, 0.65]]) {
      const k = Math.min(1, side / Math.max(img.width, img.height));
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.width * k);
      cv.height = Math.round(img.height * k);
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(img, 0, 0, cv.width, cv.height);
      const data = cv.toDataURL('image/jpeg', q);
      if (data.length < 880000) return data;
    }
    throw new Error('사진이 너무 큽니다. 더 작은 사진으로 올려 주세요.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

function posterHtml(team, d, photos) {
  const th = POSTER_THEMES.find(t => t.k === d.theme) || POSTER_THEMES[0];
  const lay = POSTER_LAYOUTS.find(l => l.k === d.layout) || POSTER_LAYOUTS[0];
  const paras = t => t.trim().split(/\n+/).map(x => `<p>${esc(x.trim())}</p>`).join('');
  const has = q => (d[`t_${q.k}`] || '').trim() || (q.figs || []).some(([slot]) => photos[slot]);
  let fig = 0;
  const figure = slot => {
    if (!photos[slot]) return '';
    fig += 1;
    return `<figure><img src="${esc(photos[slot])}" alt=""><figcaption><b>그림 ${fig}.</b> ${esc((d[`c_${slot}`] || '').trim())}</figcaption></figure>`;
  };
  const secs = POSTER_SECS.filter(has);
  return `
    <div class="poster ${lay.cls}" style="--pc:${th.c};--pcs:${th.s}">
      <div class="p-head">
        <h1>${esc(d.title) || '<span class="p-empty">제목을 입력하세요</span>'}</h1>
        ${(d.sub || '').trim() ? `<div class="p-sub">${esc(d.sub)}</div>` : ''}
        <div class="p-auth">${team.members.map(m => esc(m.name)).join(', ')} <span>(${esc(team.name)})</span></div>
        <div class="p-affil">${esc((d.affil || '').trim() || 'SLAT 학교주도활동 주제 탐구 프로젝트')}</div>
      </div>
      ${(d.abstract || '').trim() ? `<div class="p-abs"><b>요약</b><div>${paras(d.abstract)}</div></div>` : ''}
      <div class="p-body">
        ${secs.map((q, i) => `
          <section class="p-sec ${q.key ? 'key' : ''}">
            <h2>${i + 1}. ${esc(q.title)}</h2>
            ${(d[`t_${q.k}`] || '').trim() ? `<div class="p-txt">${paras(d[`t_${q.k}`])}</div>` : ''}
            ${(q.figs || []).map(([slot]) => figure(slot)).join('')}
          </section>`).join('') || '<p class="p-empty">내용을 쓰면 여기에 포스터가 만들어집니다.</p>'}
        ${(d.sources || '').trim() ? `<section class="p-sec p-ref"><h2>참고 문헌</h2><div class="p-txt">${paras(d.sources)}</div></section>` : ''}
      </div>
      <div class="p-foot"><span>SLAT 학교주도활동 · 주제 탐구 프로젝트 포스터 발표</span><span>${new Date().getFullYear()}</span></div>
    </div>`;
}

// 글자 크기를 줄여 가며 한 장에 들어가게 맞춘다. 'over'(끝까지 넘침) / 'loose'(가장 큰 글자로도 남음) / 'ok'
function fitPoster(el) {
  const body = el.querySelector('.p-body');
  const over = () => body.scrollWidth > body.clientWidth + 1 || body.scrollHeight > body.clientHeight + 1;
  // 글자를 줄이기 전에 그림 높이부터 줄여 본다(글이 읽히는 것이 더 중요하다).
  for (let pt = 11.5; pt >= 7.5; pt -= 0.25) {
    el.style.setProperty('--pf', `${pt}pt`);
    for (const ph of [72, 58, 46]) {
      el.style.setProperty('--ph', `${ph}mm`);
      if (!over()) return ph === 72 && pt === 11.5 ? 'loose' : 'ok';
    }
  }
  return 'over';
}

async function renderPoster(teamId) {
  const snap = await getDoc(doc(db, 'teams', teamId));
  if (!snap.exists()) throw new Error('팀을 찾을 수 없습니다.');
  const team = { id: snap.id, ...snap.data() };
  const me = state.me;
  const isTeacher = me.role === 'teacher';
  const got = await fetchPoster(teamId);
  if (!got) {
    return page(`<div class="card"><h2>아직 준비 중입니다</h2><p>포스터 만들기는 새 보안 규칙이 배포되어야 쓸 수 있습니다.${isTeacher ? ' <code>firestore.rules</code>를 배포해 주세요.' : ' 선생님께 알려 주세요.'}</p></div>`, 'poster');
  }
  const saved = { ...posterDefaults(team), ...got.main };
  const d = { ...saved };
  const photos = got.photos;
  const myReport = isTeacher ? null : await fetchReport(teamId, me.sid).catch(() => null);
  const who = isTeacher ? '담당 교사' : `${me.sid} ${me.name}`;
  const ref = part => doc(db, 'teams', teamId, 'poster', part);
  const chip = (name, value, cur, label, style = '') => `<label class="pick" ${style}><input type="radio" name="${name}" value="${value}" ${cur === value ? 'checked' : ''}>${esc(label)}</label>`;
  const figRow = ({ slot, hint }) => `
    <div class="photo-row">
      <label class="btn btn-sm">🖼 그림 ${photos[slot] ? '바꾸기' : '넣기'}<input type="file" accept="image/*" data-photo="${slot}" hidden></label>
      ${photos[slot] ? `<button type="button" class="btn-sm btn-danger" data-rm="${slot}">빼기</button>` : `<span class="small muted">${esc(hint)}</span>`}
    </div>
    ${photos[slot] ? `<input type="text" data-k="c_${slot}" maxlength="80" placeholder="그림 설명 (번호는 자동으로 붙습니다. 예: 환기 조건별 농도 변화)" value="${esc(d[`c_${slot}`])}" style="margin-top:6px">` : ''}`;

  page(`
    <div class="no-print">
      ${isTeacher ? `<div class="crumb"><a href="#/reports">최종 보고서</a> › ${esc(team.name)} › 포스터</div>` : ''}
      <div class="page-head">
        <div><h1>포스터 만들기</h1><p class="muted small">${esc(team.name)} · B4 1장 · 팀원이 함께 만드는 포스터입니다. 누가 저장하든 팀 전체에 반영됩니다.${got.main.updatedAt ? ` · 마지막 저장 ${fmtDateTime(got.main.updatedAt)} (${esc(got.main.updatedBy)})` : ''}</p></div>
        <div class="actions"><a class="btn" href="#/poster-guide">📄 가이드 · A4 양식</a><button id="p-save" class="btn-primary">저장</button><button id="p-print" class="btn">🖨 인쇄 / PDF</button></div>
      </div>
      <p class="err" id="p-err"></p>
    </div>
    <div class="poster-layout">
      <form class="card no-print" id="poster-form">
        <div class="poster-tips">
          <b>학회 포스터 발표 형식으로 만듭니다</b>
          <ul>
            <li>포스터 한 장만 보고도 무엇을, 어떻게 탐구해서, 무엇을 알아냈는지 알 수 있어야 합니다.</li>
            <li>문장은 “~하였다, ~이다”로 끝내고, “열심히 했다” 같은 말 대신 수치와 사실을 씁니다.</li>
            <li>칸마다 권장 글자 수가 있습니다. 모자라면 포스터가 비어 보이니 채워서 쓰세요.</li>
            <li>그래프와 표는 결과에 꼭 넣습니다. 그림 번호는 자동으로 붙으니 글에서 “그림 2와 같이”로 가리키세요.</li>
            <li>글자 크기와 배치는 자동으로 맞춰집니다. 미리보기를 보면서 쓰세요.</li>
          </ul>
        </div>
        <div class="field"><label>색</label><div class="picks">${POSTER_THEMES.map(t => chip('theme', t.k, d.theme, t.name, `style="--dot:${t.c}"`)).join('')}</div></div>
        <div class="field"><label>판형</label><div class="picks">${POSTER_LAYOUTS.map(l => chip('layout', l.k, d.layout, l.name)).join('')}</div></div>
        <div class="field"><label for="p-title">제목 <span class="hint">무엇을 탐구했는지 드러나게</span></label><input type="text" id="p-title" data-k="title" maxlength="60" value="${esc(d.title)}"></div>
        <div class="field"><label for="p-sub">부제 <span class="hint">안 써도 됩니다</span></label><input type="text" id="p-sub" data-k="sub" maxlength="80" value="${esc(d.sub)}"></div>
        <div class="field"><label for="p-affil">소속 <span class="hint">예: ○○고등학교 1학년</span></label><input type="text" id="p-affil" data-k="affil" maxlength="60" value="${esc(d.affil)}"></div>
        <div class="field poster-sec">
          <label for="p-abstract">요약</label>
          <p class="guide">포스터 전체를 3~4문장으로 줄인 글입니다. 무엇을 알아보려고, 어떻게 탐구했고, 무엇을 알아냈는지 씁니다. 다른 칸을 다 쓴 뒤 마지막에 쓰는 것이 좋습니다.</p>
          <textarea id="p-abstract" data-k="abstract" rows="6" maxlength="800">${esc(d.abstract)}</textarea>
          <div class="report-under"><span></span><span class="count" data-pcount="abstract"></span></div>
        </div>
        ${POSTER_SECS.map((q, i) => `
          <div class="field poster-sec" data-sec="${q.k}">
            <label for="p-t-${q.k}">${i + 1}. ${esc(q.title)}</label>
            <p class="guide">${esc(q.guide)}</p>
            <textarea id="p-t-${q.k}" data-k="t_${q.k}" rows="10" maxlength="${POSTER_TEXT_MAX}" placeholder="${esc(q.starter)}">${esc(d[`t_${q.k}`])}</textarea>
            <div class="report-under">
              ${myReport && q.from && (myReport[q.from] || '').trim() ? `<button type="button" class="btn-sm" data-from="${q.k}">내 최종 보고서에서 가져오기</button>` : '<span></span>'}
              <span class="count" data-pcount="${q.k}"></span>
            </div>
            ${POSTER_FIGS.filter(f => f.sec === q.k).map(figRow).join('')}
          </div>`).join('')}
        <div class="field poster-sec"><label for="p-src">참고 문헌 <span class="hint">한 줄에 하나씩. 지은이, 제목, 출판사·사이트, 연도</span></label>
          <textarea id="p-src" data-k="sources" rows="4" maxlength="600">${esc(d.sources)}</textarea></div>
      </form>
      <div class="poster-side">
        <p class="err no-print" id="p-over"></p>
        <div class="poster-stage" id="p-stage"></div>
      </div>
    </div>`, 'poster');

  // 인쇄할 때 용지를 포스터 크기(B4)에 맞춘다. 다른 화면으로 가면 route()가 지운다.
  const pageStyle = document.createElement('style');
  pageStyle.id = 'poster-page-style';
  document.head.appendChild(pageStyle);

  const stage = $('#p-stage');
  const scale = () => {
    const el = stage.firstElementChild;
    if (!el) return;
    const k = Math.min(1, stage.clientWidth / el.offsetWidth);
    el.style.transform = `scale(${k})`;
    stage.style.height = `${el.offsetHeight * k}px`;
  };
  const draw = () => {
    stage.innerHTML = posterHtml(team, d, photos);
    const el = stage.firstElementChild;
    pageStyle.textContent = `@page { size: ${d.layout === 'land' ? '364mm 257mm' : '257mm 364mm'}; margin: 0; }`;
    const fit = () => {
      const r = fitPoster(el);
      const msg = $('#p-over');
      msg.className = `no-print ${r === 'over' ? 'err' : 'small muted'}`;
      msg.textContent = r === 'over' ? '⚠ 내용이 한 장에 다 들어가지 않습니다. 글을 줄이거나 그림을 빼 주세요.'
        : r === 'loose' ? '아직 빈 곳이 많습니다. 탐구 방법과 결과를 더 자세히 쓰거나 그림을 넣으세요.' : '';
      scale();
    };
    fit();
    el.querySelectorAll('img').forEach(im => { if (!im.complete) im.onload = fit; });
  };
  const recs = [{ k: 'abstract', id: '#p-abstract', rec: [150, 300] }, ...POSTER_SECS.map(q => ({ k: q.k, id: `#p-t-${q.k}`, rec: q.rec }))];
  const counts = () => recs.forEach(q => {
    const n = $(q.id).value.trim().length;
    const el = $(`[data-pcount="${q.k}"]`);
    el.textContent = `${n}자 (권장 ${q.rec[0]}~${q.rec[1]}자)${n && n < q.rec[0] ? ' · 더 써야 합니다' : ''}`;
    el.classList.toggle('over', n > q.rec[1] || (n > 0 && n < q.rec[0]));
  });
  // 글이 길어지면 입력칸이 따라 늘어나 전체가 한눈에 보이게 한다.
  const grow = ta => { ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight + 2}px`; };
  draw();
  counts();
  $$('#poster-form textarea').forEach(grow);
  window.onresize = scale;

  let timer;
  const form = $('#poster-form');
  form.addEventListener('input', e => {
    const t = e.target;
    if (t.tagName === 'TEXTAREA') grow(t);
    if (t.type === 'radio') d[t.name] = t.value;
    else if (t.dataset.k) d[t.dataset.k] = t.value;
    else return;
    state.dirty = true;
    counts();
    clearTimeout(timer);
    timer = setTimeout(draw, 200);
  });
  const fail = e => { $('#p-err').textContent = friendlyError(e); };

  $$('[data-from]').forEach(b => b.onclick = () => {
    const q = POSTER_SECS.find(x => x.k === b.dataset.from);
    const ta = $(`#p-t-${q.k}`);
    if (ta.value.trim() && !confirm('지금 쓴 내용을 지우고 내 최종 보고서의 답으로 바꿀까요?')) return;
    ta.value = myReport[q.from].slice(0, POSTER_TEXT_MAX);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    toast('가져왔습니다. 포스터 문체(~하였다)에 맞게 고쳐 쓰세요.');
  });

  // 글 저장: 바뀐 항목만 보내서 다른 팀원이 고친 다른 칸을 덮어쓰지 않는다.
  const save = async () => {
    $('#p-err').textContent = '';
    if (me.preview) { $('#p-err').textContent = PREVIEW_BLOCK; return false; }
    const changed = Object.fromEntries(Object.keys(d).filter(k => d[k] !== saved[k]).map(k => [k, d[k]]));
    try {
      await setDoc(ref('main'), { ...changed, updatedAt: new Date().toISOString(), updatedBy: who }, { merge: true });
      Object.assign(saved, d);
      state.dirty = false;
      return true;
    } catch (e) {
      fail(e);
      return false;
    }
  };
  $('#p-save').onclick = async () => { if (await save()) toast('저장했습니다.'); };
  $('#p-print').onclick = () => window.print();

  // 그림은 고르는 즉시 저장한다. 화면을 다시 그려야 해서 글도 함께 저장해 둔다.
  $$('[data-photo]').forEach(inp => inp.onchange = async () => {
    const file = inp.files[0];
    if (!file) return;
    $('#p-err').textContent = '';
    try {
      const data = await shrinkPhoto(file);
      if (me.preview) { $('#p-err').textContent = PREVIEW_BLOCK; return; }
      toast('그림을 올리는 중…');
      await setDoc(ref(`photo-${inp.dataset.photo}`), { data, updatedAt: new Date().toISOString() });
      if (await save()) { toast('그림을 넣었습니다.'); route(); }
    } catch (e) {
      fail(e);
    }
  });
  $$('[data-rm]').forEach(b => b.onclick = async () => {
    if (me.preview) { $('#p-err').textContent = PREVIEW_BLOCK; return; }
    try {
      await deleteDoc(ref(`photo-${b.dataset.rm}`));
      if (await save()) route();
    } catch (e) {
      fail(e);
    }
  });
}

// ---------- 포스터 가이드 (A4 양식) ----------
// 포스터에 들어갈 글과 그림을 손으로 먼저 써 보는 양식(2쪽)과 칸별 작성 요령(1쪽). 다 쓴 뒤 [포스터]에 옮겨 쓴다.

function renderPosterGuide() {
  const me = state.me;
  const isTeacher = me.role === 'teacher';
  // 양식에서 각 칸이 차지하는 높이 비율
  const weight = { motive: 3, theory: 3.4, method: 4.6, result: 5, conclusion: 3.2, difficulty: 2.6, insight: 2.6 };
  const front = ['motive', 'theory', 'method'];
  const sec = (q, i) => `
    <section style="flex:${weight[q.k]}">
      <h2><span>${i + 1}. ${esc(q.title)}</span><em>${q.rec[0]}~${q.rec[1]}자</em></h2>
      <p class="g-hint">${esc(q.guide)}</p>
      <div class="g-row">
        <div class="g-lines"></div>
        ${q.figs ? `<div class="g-figs">${q.figs.map(([, hint]) => `<div class="g-fig"><b>그림 넣는 자리</b><span>${esc(hint)}</span></div>`).join('')}</div>` : ''}
      </div>
    </section>`;
  const secs = keys => POSTER_SECS.map((q, i) => (keys.includes(q.k) ? sec(q, i) : '')).join('');
  // 포스터 배치도(세로 3단): 어느 칸이 어디에 놓이는지
  const map = `
    <div class="g-map">
      <div class="m-head">제목 · 부제 · 팀원 · 소속</div>
      <div class="m-abs">요약</div>
      <div class="m-cols">
        <div><span>1. 동기 및 목적</span><span>2. 이론적 배경</span><span class="f">그림</span><span>3. 탐구 방법</span></div>
        <div><span class="f">그림</span><span>4. 탐구 결과</span><span class="f">그림</span><span class="f">그림</span></div>
        <div><span>5. 결론 및 논의</span><span>6. 어려움과 한계</span><span>7. 느낀 점·후속 탐구</span><span>참고 문헌</span></div>
      </div>
    </div>`;

  page(`
    <div class="no-print">
      <div class="page-head">
        <div><h1>포스터 가이드</h1><p class="muted small">포스터에 들어갈 글과 그림을 먼저 손으로 써 보는 A4 양식입니다. 인쇄해서 팀이 함께 채운 뒤 [포스터]에 옮겨 쓰세요.</p></div>
        <div class="actions"><button class="btn-primary" onclick="window.print()">🖨 양식 인쇄 (A4 3쪽)</button>${isTeacher ? '' : `<a class="btn" href="#/team/${me.teamId}/poster">포스터 만들러 가기</a>`}</div>
      </div>
      <div class="card guide-steps">
        <b>만드는 순서</b>
        <ol>
          <li>아래 양식을 인쇄해서, 칸마다 무엇을 쓸지 팀원끼리 나누어 맡습니다.</li>
          <li>칸 위에 적힌 안내와 글자 수를 보고 손으로 초안을 씁니다. 3쪽의 ‘이렇게 시작하세요’를 참고합니다.</li>
          <li>그림 자리에 넣을 사진·그래프를 정합니다. 그래프는 화면을 캡처하고, 사진은 밝은 곳에서 가까이 찍습니다.</li>
          <li>사이트의 [포스터]에 옮겨 쓰고 그림을 올립니다. 글자 크기와 배치는 자동으로 맞춰집니다.</li>
          <li>미리보기에서 빈 곳이나 넘치는 곳이 없는지 확인하고 저장합니다.</li>
        </ol>
      </div>
    </div>
    <div class="guide-stage">
      <div class="pguide">
        <div class="g-head">
          <div class="g-slot big"><b>제목</b> 무엇을 탐구했는지 드러나게 씁니다 (60자 이내)</div>
          <div class="g-slot"><b>부제</b> 안 써도 됩니다. 탐구 문제를 한 문장으로</div>
          <div class="g-pair"><div class="g-slot"><b>팀명 · 팀원</b></div><div class="g-slot"><b>소속</b> 예: ○○고등학교 1학년</div></div>
        </div>
        <div class="g-col">
          <section style="flex:2.6">
            <h2 class="alt"><span>요약</span><em>150~300자</em></h2>
            <p class="g-hint">포스터 전체를 3~4문장으로 줄인 글입니다. 무엇을 알아보려고, 어떻게 탐구했고, 무엇을 알아냈는지 씁니다. 다른 칸을 다 쓴 뒤 마지막에 씁니다.</p>
            <div class="g-row"><div class="g-lines"></div></div>
          </section>
          ${secs(front)}
        </div>
        <div class="g-foot"><span>SLAT 포스터 양식 · 뒷면에 이어서 씁니다</span><span>1 / 3</span></div>
      </div>
      <div class="pguide">
        <div class="g-col">
          ${secs(POSTER_SECS.map(q => q.k).filter(k => !front.includes(k)))}
          <section style="flex:1.5"><h2><span>참고 문헌</span><em>한 줄에 하나씩</em></h2><p class="g-hint">지은이, 제목, 출판사나 사이트, 연도 순서로 씁니다.</p><div class="g-row"><div class="g-lines"></div></div></section>
        </div>
        <div class="g-foot"><span>SLAT 포스터 양식 · 다 쓴 뒤 사이트의 [포스터]에 옮겨 씁니다</span><span>2 / 3</span></div>
      </div>
      <div class="pguide g-tips">
        <h1>칸별 작성 요령</h1>
        <div class="g-where">
          ${map}
          <div><h2>포스터에 놓이는 자리</h2>
            <p>왼쪽은 완성된 포스터(세로 3단)의 배치입니다. 위에 제목과 요약이 오고, 그 아래로 1번부터 차례로 단을 채워 내려갑니다. 그림은 이론적 배경에 1장, 탐구 방법에 1장, 탐구 결과에 2장까지 넣을 수 있고 해당 글 바로 아래에 놓입니다.</p>
            <p>글이 길어지면 글자가 작아지고, 짧으면 지면이 빕니다. 칸마다 적힌 권장 글자 수에 맞춰 쓰면 한 장에 알맞게 들어갑니다. 실제 포스터는 B4 1장으로 인쇄됩니다.</p></div>
        </div>
        <table>
          <thead><tr><th>칸</th><th>무엇을 쓰는가</th><th>이렇게 시작하세요</th></tr></thead>
          <tbody>
            <tr><td><b>요약</b><br>150~300자</td><td>탐구 전체를 3~4문장으로 줄인 글. 목적, 방법, 결과, 결론이 한 문장씩 들어갑니다.</td><td>본 탐구는 ~을 알아보고자 하였다. ~을 이용하여 ~을 측정하였다. 그 결과 ~하였으며, 이는 ~ 때문으로 해석된다.</td></tr>
            ${POSTER_SECS.map((q, i) => `<tr><td><b>${i + 1}. ${esc(q.title)}</b><br>${q.rec[0]}~${q.rec[1]}자</td><td>${esc(q.guide)}</td><td>${esc(q.starter)}</td></tr>`).join('')}
          </tbody>
        </table>
        <div class="g-two">
          <div><h2>글 쓸 때</h2><ul>
            <li>문장은 “~하였다, ~이다”로 끝냅니다.</li>
            <li>“많이, 꽤, 열심히” 대신 숫자와 단위를 씁니다.</li>
            <li>결과 칸에는 사실만, 해석은 결론 칸에 씁니다.</li>
            <li>가져온 내용은 참고 문헌에 적습니다.</li>
          </ul></div>
          <div><h2>그림 넣을 때</h2><ul>
            <li>그림은 3장 이상, 결과에는 그래프나 표를 꼭 넣습니다.</li>
            <li>그래프에는 축 이름과 단위, 범례가 보여야 합니다.</li>
            <li>사진은 밝은 곳에서 가까이 찍습니다.</li>
            <li>그림 번호는 자동으로 붙습니다. 설명만 한 줄 씁니다.</li>
          </ul></div>
        </div>
        <div class="g-check"><h2>내기 전에 확인</h2>
          <span>☐ 제목만 보고 무엇을 탐구했는지 알 수 있다</span><span>☐ 탐구 목적이 한 문장으로 적혀 있다</span>
          <span>☐ 바꾼 조건과 같게 한 조건이 적혀 있다</span><span>☐ 결과에 숫자와 그래프가 있다</span>
          <span>☐ 결론이 목적(가설)에 답하고 있다</span><span>☐ 빈 칸과 넘치는 칸이 없다</span>
        </div>
        <div class="g-foot" style="margin-top:auto"><span>SLAT 포스터 양식</span><span>3 / 3</span></div>
      </div>
    </div>`, 'guide');

  const pageStyle = document.createElement('style');
  pageStyle.id = 'poster-page-style';
  pageStyle.textContent = '@page { size: 210mm 297mm; margin: 0; }';
  document.head.appendChild(pageStyle);

  // 줄 칸: 칸 높이를 약 8mm 간격으로 나눠 선을 긋는다.
  const row = 8 * 96 / 25.4;
  $$('.g-lines').forEach(box => {
    const h = box.clientHeight;
    const n = Math.max(1, Math.round(h / row));
    for (let i = 1; i < n; i++) {
      const line = document.createElement('i');
      line.style.top = `${(h * i) / n}px`;
      box.appendChild(line);
    }
  });
  const stage = $('.guide-stage');
  const scale = () => $$('.pguide').forEach(el => { el.style.zoom = Math.min(1, stage.clientWidth / el.offsetWidth); });
  scale();
  window.onresize = scale;
}

// ---------- 세특 작성 (교사 전용) ----------
// 학생의 최종 보고서를 옆에 두고 교사가 세특을 쓴다.
// seteuk/{학번} 문서는 교사만 읽고 쓴다(firestore.rules). 학생 화면에는 이 메뉴와 경로가 없다.

const SETEUK_MAX_BYTES = 1500;
// 기재요령상 확인이 필요한 낱말(상호·기관명, 대회·수상, 논문 등). 걸린다고 다 틀린 것은 아니고 한 번 더 보라는 뜻.
const SETEUK_WATCH = ['유튜브', '네이버', '구글', '위키', '블로그', '카페', '갤러리', '티스토리', '지피티', 'GPT', '제미나이',
  '대회', '수상', '논문', '특허', '자격증', '모의고사', '방과후', '학원'];

function seteukCount(t) {
  return {
    chars: t.length,
    noSpace: t.replace(/\s/g, '').length,
    bytes: [...t].reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 3 : 1), 0),
  };
}

function seteukLint(t) {
  const w = [];
  const sp = t.match(/[·•※★☆◆◇■□▶▷→←↑↓「」『』《》〈〉【】]/g);
  if (sp) w.push(`특수문자 ${[...new Set(sp)].join(' ')} — 기재요령은 특수문자를 피하라고 합니다.`);
  if (/다\.(\s|$)/.test(t)) w.push('‘~다.’로 끝난 문장이 있습니다. 명사형 어미(~함, ~임)로 끝내세요.');
  if (/\n/.test(t.trim())) w.push('줄바꿈이 있습니다. 한 문단으로 쓰고, 줄바꿈도 1바이트로 셉니다.');
  const watch = SETEUK_WATCH.filter(k => t.toLowerCase().includes(k.toLowerCase()));
  if (watch.length) w.push(`확인할 낱말: ${watch.join(', ')} — 상호·기관명, 대회·수상, 논문 등은 쓸 수 없습니다.`);
  return w;
}

// {학번: {text, teamId, name, done, updatedAt}} 또는 보안 규칙이 없으면 null
async function fetchSeteuk() {
  try {
    const out = {};
    (await getDocs(collection(db, 'seteuk'))).forEach(d => { out[d.id] = d.data(); });
    return out;
  } catch (e) {
    if (e.code === 'permission-denied') return null;
    throw e;
  }
}

async function fetchTeamsOrdered() {
  return (await getDocs(collection(db, 'teams'))).docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || a.name.localeCompare(b.name, 'ko'));
}

const SETEUK_RULES_NOTICE = `<div class="card"><h2>보안 규칙 게시 필요</h2><p>세특은 교사만 볼 수 있도록 새 보안 규칙으로 보호합니다. 저장소의 <code>firestore.rules</code>를 Firebase 콘솔 <b>Firestore → 규칙</b>에 붙여 넣고 [게시]해 주세요.</p></div>`;

async function renderSeteukList() {
  const [teams, seteuk] = await Promise.all([fetchTeamsOrdered(), fetchSeteuk()]);
  if (!seteuk) return page(SETEUK_RULES_NOTICE, 'seteuk');
  await Promise.all(teams.map(async t => { t.reports = (await fetchReports(t.id)) || {}; }));
  const all = teams.flatMap(t => t.members.map(m => ({ t, m, r: t.reports[m.sid] || emptyReport(), s: seteuk[m.sid] || {} })));
  const written = all.filter(x => (x.s.text || '').trim());

  page(`
    <div class="page-head">
      <div><h1>세특 작성</h1><p class="muted small">교사만 볼 수 있습니다. 학생 이름을 누르면 최종 보고서를 옆에 두고 세특을 쓰고 고칠 수 있습니다.</p></div>
      <div class="actions"><button class="btn" id="st-import-open">초안 붙여넣기</button><button class="btn" id="st-html">⬇ 보고서+세특 HTML</button><button class="btn" id="st-csv">⬇ 세특 CSV</button></div>
    </div>
    <div class="card" id="st-import" hidden>
      <h2 style="margin-bottom:6px">초안 붙여넣기</h2>
      <p class="small muted" style="margin-top:0">한 줄에 한 명씩 <code>학번 이름|세특 내용</code> 형식으로 붙여 넣거나 같은 형식의 .txt 파일을 고르세요. 학번으로 학생을 찾습니다.</p>
      <textarea id="st-import-text" rows="8" placeholder="10709 홍길동|키보드의 입력 원리를 탐구하며 …"></textarea>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px">
        <label class="btn btn-sm" style="margin:0;font-weight:500">📄 파일에서 읽기<input type="file" id="st-import-file" accept=".txt,text/plain" hidden></label>
        <label class="small" style="display:inline-flex;gap:6px;align-items:center;margin:0;font-weight:500"><input type="checkbox" id="st-import-over"> 이미 쓴 세특도 덮어쓰기</label>
        <span style="flex:1"></span>
        <button class="btn-primary" id="st-import-run">불러오기</button>
      </div>
      <p class="err" id="st-import-err"></p>
    </div>
    <div class="stats">
      <div class="stat"><div class="num">${written.length}<small> / ${all.length}</small></div><div class="lbl">세특 작성</div></div>
      <div class="stat"><div class="num">${all.filter(x => x.s.done).length}</div><div class="lbl">확정</div></div>
      <div class="stat"><div class="num">${all.filter(x => DONE.includes(x.r.status)).length}<small> / ${all.length}</small></div><div class="lbl">최종 보고서 제출</div></div>
      <div class="stat ${written.some(x => seteukLint(x.s.text).length) ? 'alert' : ''}"><div class="num">${written.filter(x => seteukLint(x.s.text).length).length}</div><div class="lbl">확인할 점이 있는 세특</div></div>
    </div>
    ${teams.map(t => `
      <div class="section-title"><h2>${esc(t.name)}</h2><span class="muted small">${esc(t.topic)}</span></div>
      <div class="table-scroll"><table class="st-table">
        <thead><tr><th>학생</th><th>최종 보고서</th><th>세특</th><th class="num">분량</th><th></th></tr></thead>
        <tbody>${t.members.map(m => {
          const r = t.reports[m.sid] || emptyReport();
          const s = seteuk[m.sid] || {};
          const text = (s.text || '').trim();
          const c = seteukCount(text);
          const lint = text ? seteukLint(text) : [];
          return `<tr>
            <td class="nm"><a href="#/seteuk/${t.id}/${esc(m.sid)}"><b>${esc(m.name)}</b></a> <span class="small muted">${esc(m.sid)}</span></td>
            <td><span class="badge ${STATUS[r.status].cls}">${STATUS[r.status].label}</span></td>
            <td class="st-preview">${text ? `${s.done ? '<span class="badge st-approved">확정</span> ' : ''}${lint.length ? '<span class="badge st-revise" title="' + esc(lint.join('\n')) + '">확인</span> ' : ''}${esc(text.slice(0, 70))}${text.length > 70 ? '…' : ''}` : '<span class="muted">아직 없음</span>'}</td>
            <td class="num small">${text ? `${c.chars}자<br><span class="${c.bytes > SETEUK_MAX_BYTES ? 'over' : 'muted'}">${c.bytes}B</span>` : ''}</td>
            <td><a class="btn btn-sm" href="#/seteuk/${t.id}/${esc(m.sid)}">${text ? '보기·고치기' : '쓰기'}</a></td>
          </tr>`;
        }).join('') || '<tr><td class="muted" colspan="5">팀원이 없습니다.</td></tr>'}</tbody>
      </table></div>`).join('')}
    <p class="small muted" style="margin-top:14px">분량은 공백 포함 글자 수와 NEIS 바이트(한글 3, 영문·숫자·공백 1)입니다. 세특 한도는 ${SETEUK_MAX_BYTES.toLocaleString('ko-KR')}바이트(한글 500자)이며, 영역별 한도는 학교 기준을 따르세요.</p>`, 'seteuk');

  $('#st-import-open').onclick = () => { $('#st-import').hidden = !$('#st-import').hidden; };
  $('#st-import-file').onchange = async e => {
    const f = e.target.files[0];
    if (f) $('#st-import-text').value = await f.text();
  };
  $('#st-import-run').onclick = async () => {
    $('#st-import-err').textContent = '';
    const bySid = new Map(all.map(x => [x.m.sid, x]));
    const lines = $('#st-import-text').value.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const over = $('#st-import-over').checked;
    const batch = writeBatch(db);
    const done = [], skipped = [], unknown = [];
    for (const line of lines) {
      const m = line.match(/^([0-9A-Za-z-]+)[^|]*\|\s*(.+)$/);
      if (!m) { unknown.push(line.slice(0, 15)); continue; }
      const x = bySid.get(m[1]);
      if (!x) { unknown.push(m[1]); continue; }
      if ((x.s.text || '').trim() && !over) { skipped.push(x.m.name); continue; }
      batch.set(doc(db, 'seteuk', x.m.sid), { text: m[2].trim(), teamId: x.t.id, name: x.m.name, done: false, updatedAt: new Date().toISOString() }, { merge: true });
      done.push(x.m.name);
    }
    if (!done.length) {
      $('#st-import-err').textContent = `불러올 내용이 없습니다.${skipped.length ? ` 이미 세특이 있는 학생 ${skipped.length}명은 건너뛰었습니다(덮어쓰기를 체크하면 바꿉니다).` : ''}${unknown.length ? ` 명단에서 찾지 못한 줄: ${unknown.join(', ')}` : ''}`;
      return;
    }
    try {
      await batch.commit();
      toast(`${done.length}명의 세특을 불러왔습니다.${skipped.length ? ` ${skipped.length}명은 건너뜀.` : ''}${unknown.length ? ` 찾지 못한 줄 ${unknown.length}개.` : ''}`);
      route();
    } catch (e) {
      $('#st-import-err').textContent = friendlyError(e);
    }
  };
  $('#st-csv').onclick = () => saveCsv([
    ['팀명', '학번', '이름', '세특', '글자 수(공백 포함)', '바이트', '확정'],
    ...all.map(({ t, m, s }) => {
      const text = (s.text || '').trim();
      const c = seteukCount(text);
      return [t.name, m.sid, m.name, text, text ? c.chars : '', text ? c.bytes : '', s.done ? 'O' : ''];
    }),
  ], `SLAT_세특_${todayStr()}.csv`);
  $('#st-html').onclick = async () => {
    const css = await fetch('style.css').then(r => (r.ok ? r.text() : '')).catch(() => '');
    saveFile(seteukExportHtml(css, teams, seteuk), `SLAT_보고서_세특_${todayStr()}.html`, 'text/html;charset=utf-8');
  };
}

const SETEUK_EXPORT_CSS = `
body { background: var(--bg); }
.x-wrap { max-width: 1320px; margin: 0 auto; padding: 28px 20px 60px; }
.x-cover h1 { font-size: 24px; margin: 0 0 4px; }
.x-cover p { margin: 2px 0; }
.x-warn { color: var(--danger); font-weight: 700; }
.x-toc { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; margin-top: 18px; }
.x-toc section { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); padding: 12px 16px; }
.x-toc h2 { font-size: 15px; margin: 0 0 6px; }
.x-toc ol { margin: 0; padding-left: 20px; }
.x-toc li { margin: 3px 0; }
.x-toc a { color: var(--text); }
.x-student { margin-top: 40px; scroll-margin-top: 12px; }
.x-bar { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; border-bottom: 2px solid var(--accent); padding-bottom: 6px; margin-bottom: 14px; }
.x-bar b { font-size: 18px; }
.x-bar .x-team { color: var(--muted); }
.x-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(300px, 430px); gap: 20px; align-items: start; }
.x-report .rdoc { margin: 0; max-width: none; padding: 22px 24px; font-size: 14px; }
.x-seteuk { position: sticky; top: 12px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); padding: 16px 18px; }
.x-seteuk h2 { font-size: 15px; margin: 0 0 10px; }
.x-text { margin: 0; font-size: 15px; line-height: 1.85; text-align: justify; word-break: keep-all; overflow-wrap: anywhere; }
.x-count { margin: 12px 0 0; font-size: 13px; color: var(--muted); }
.x-count .over { color: var(--danger); }
.x-empty { color: var(--muted); }
.x-top { display: inline-block; margin-top: 12px; font-size: 13px; }
@media (max-width: 820px) {
  .x-grid { grid-template-columns: minmax(0, 1fr); }
  .x-seteuk { position: static; order: -1; }
}
@media print {
  @page { size: A4; margin: 14mm 15mm; }
  body { background: #fff; }
  .x-wrap { padding: 0; max-width: none; }
  .x-student { break-before: page; margin: 0; }
  .x-grid { display: flex; flex-direction: column; gap: 10px; }
  .x-seteuk { order: -1; position: static; box-shadow: none; border: 1.5px solid #111; border-radius: 0; break-inside: avoid; }
  .x-text { font-size: 11pt; }
  .x-report .report-sheet { break-after: auto; }
  .x-top { display: none; }
}`;

// 모든 학생의 최종 보고서와 세특을 나란히 담은 HTML 한 파일. 로그인 없이 열리며, 인쇄하면 학생마다 새 쪽(세특 → 보고서).
function seteukExportHtml(css, teams, seteuk) {
  const groups = teams.map(t => ({ t, list: t.members.map(m => ({ m, r: (t.reports || {})[m.sid] || emptyReport(), s: seteuk[m.sid] || {} })) }));
  const total = groups.reduce((n, g) => n + g.list.length, 0);
  const box = s => {
    const text = (s.text || '').trim();
    if (!text) return '<p class="x-empty">아직 세특이 없습니다.</p>';
    const c = seteukCount(text);
    return `<p class="x-text">${esc(text)}</p>
      <p class="x-count">${c.chars}자 · <b class="${c.bytes > SETEUK_MAX_BYTES ? 'over' : ''}">${c.bytes.toLocaleString('ko-KR')}</b> / ${SETEUK_MAX_BYTES.toLocaleString('ko-KR')}바이트</p>`;
  };
  const badges = (r, s) => `<span class="badge ${STATUS[r.status].cls}">보고서 ${STATUS[r.status].label}</span>${(s.text || '').trim() ? (s.done ? ' <span class="badge st-approved">세특 확정</span>' : ' <span class="badge st-draft">세특 작성 중</span>') : ' <span class="badge st-empty">세특 없음</span>'}`;
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SLAT 최종 보고서와 세특</title>
<style>${css}
${SETEUK_EXPORT_CSS}</style>
</head>
<body>
<main class="x-wrap" id="top">
  <header class="x-cover">
    <h1>SLAT 최종 보고서와 세특</h1>
    <p class="muted">${total}명 · ${esc(new Date().toLocaleString('ko-KR'))} 기준</p>
    <p class="x-warn">교사용 자료입니다. 학생 개인정보가 들어 있으니 외부에 공유하지 마세요.</p>
  </header>
  <nav class="x-toc">${groups.map(({ t, list }) => `
    <section><h2>${esc(t.name)}</h2><ol>${list.map(({ m, s }) => `
      <li><a href="#s-${esc(m.sid)}">${esc(m.sid)} ${esc(m.name)}</a>${s.done ? ' <span class="badge st-approved">확정</span>' : ''}</li>`).join('')}</ol></section>`).join('')}
  </nav>
  ${groups.map(({ t, list }) => list.map(({ m, r, s }) => `
  <section class="x-student" id="s-${esc(m.sid)}">
    <div class="x-bar"><span class="x-team">${esc(t.name)}</span><b>${esc(m.sid)} ${esc(m.name)}</b>${badges(r, s)}</div>
    <div class="x-grid">
      <div class="x-report">${r.status === 'empty' ? '<div class="card x-empty">아직 작성한 최종 보고서가 없습니다.</div>' : reportSheet(t, m, r)}</div>
      <aside class="x-seteuk"><h2>세부능력 및 특기사항</h2>${box(s)}<a class="x-top" href="#top">↑ 목차로</a></aside>
    </div>
  </section>`).join('')).join('')}
</main>
</body>
</html>`;
}

async function renderSeteuk(teamId, sid) {
  const [teams, { team }, r, snap] = await Promise.all([
    fetchTeamsOrdered(), fetchTeam(teamId), fetchReport(teamId, sid).catch(() => emptyReport()),
    getDoc(doc(db, 'seteuk', sid)).catch(e => (e.code === 'permission-denied' ? null : Promise.reject(e))),
  ]);
  if (!snap) return page(SETEUK_RULES_NOTICE, 'seteuk');
  const m = team.members.find(x => x.sid === sid);
  if (!m) throw new Error('팀원을 찾을 수 없습니다.');
  const s = snap.exists() ? snap.data() : {};
  const order = teams.flatMap(t => t.members.map(x => ({ teamId: t.id, sid: x.sid, name: x.name })));
  const i = order.findIndex(x => x.teamId === teamId && x.sid === sid);
  const prev = order[i - 1], next = order[i + 1];
  const nav = x => `#/seteuk/${x.teamId}/${encodeURIComponent(x.sid)}`;

  page(`
    <div class="crumb"><a href="#/seteuk">세특 작성</a> › ${esc(team.name)} › ${esc(m.name)}</div>
    <div class="page-head">
      <div><h1>${esc(m.name)} <span class="muted small">${esc(m.sid)} · ${esc(team.name)}</span></h1>
        <p class="muted small">왼쪽은 학생이 제출한 최종 보고서, 오른쪽은 세특입니다. 세특은 교사만 볼 수 있습니다.</p></div>
      <div class="actions">${prev ? `<a class="btn" href="${nav(prev)}">‹ ${esc(prev.name)}</a>` : ''}${next ? `<a class="btn" href="${nav(next)}">${esc(next.name)} ›</a>` : ''}</div>
    </div>
    <div class="seteuk-layout">
      <div class="seteuk-report">${r.status === 'empty' ? '<div class="card muted">아직 작성한 최종 보고서가 없습니다.</div>' : reportSheet(team, m, r)}</div>
      <div class="card seteuk-editor">
        <div class="seteuk-editor-head"><h2>세특</h2>
          <label class="small" style="display:inline-flex;gap:6px;align-items:center;margin:0;font-weight:500"><input type="checkbox" id="st-done" ${s.done ? 'checked' : ''}> 확정</label></div>
        <textarea id="st-text" rows="12" placeholder="보고서를 읽고 직접 관찰한 내용을 바탕으로 쓰세요.">${esc(s.text || '')}</textarea>
        <div class="st-count" id="st-count"></div>
        <div class="progress budget-bar"><span id="st-bar" style="width:0;background:var(--accent)"></span></div>
        <ul class="st-lint" id="st-lint"></ul>
        <div class="form-actions">
          <span class="grow small" id="st-saved">${s.updatedAt ? `마지막 저장 ${fmtDateTime(s.updatedAt)}` : '저장 전'}</span>
          <button type="button" id="st-copy">복사</button>
          <button type="button" class="btn-primary" id="st-save">저장</button>
        </div>
        <p class="err" id="st-err"></p>
        <details class="small"><summary>쓸 때 확인할 것</summary><ul class="st-tips">
          <li>교사가 직접 관찰한 내용을 근거로 씁니다. 학생 보고서는 참고 자료입니다.</li>
          <li>어떤 과제였는지, 막힌 지점과 대응, 처음과 나중의 변화, 다음 공부로 이어진 흐름이 보이게 씁니다.</li>
          <li>일반적인 칭찬보다 구체적인 장면을 씁니다. 고교 수준을 넘는 내용은 학생이 설명할 수 있는지 확인합니다.</li>
          <li>상호·기관·강사명, 대회·수상, 논문, 자격증은 쓸 수 없습니다. AI가 만든 문장은 그대로 넣지 말고 고쳐 씁니다.</li>
        </ul></details>
      </div>
    </div>`, 'seteuk');

  const ta = $('#st-text');
  const update = () => {
    const t = ta.value.trim();
    const c = seteukCount(t);
    $('#st-count').innerHTML = `<b>${c.chars}</b>자 (공백 제외 ${c.noSpace}자) · <b class="${c.bytes > SETEUK_MAX_BYTES ? 'over' : ''}">${c.bytes.toLocaleString('ko-KR')}</b> / ${SETEUK_MAX_BYTES.toLocaleString('ko-KR')}바이트`;
    $('#st-bar').style.width = `${Math.min(100, c.bytes / SETEUK_MAX_BYTES * 100)}%`;
    $('#st-bar').style.background = c.bytes > SETEUK_MAX_BYTES ? 'var(--danger)' : 'var(--accent)';
    const lint = t ? seteukLint(t) : [];
    $('#st-lint').innerHTML = lint.map(x => `<li>⚠ ${esc(x)}</li>`).join('');
  };
  update();
  ta.addEventListener('input', () => { state.dirty = true; update(); });
  $('#st-done').onchange = () => { state.dirty = true; };
  $('#st-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(ta.value.trim()); toast('복사했습니다.'); } catch { ta.select(); toast('선택했습니다. Ctrl+C로 복사하세요.'); }
  };
  $('#st-save').onclick = async () => {
    $('#st-err').textContent = '';
    $('#st-save').disabled = true;
    try {
      const now = new Date().toISOString();
      await setDoc(doc(db, 'seteuk', sid), { text: ta.value.trim(), teamId, name: m.name, done: $('#st-done').checked, updatedAt: now }, { merge: true });
      state.dirty = false;
      $('#st-saved').textContent = `마지막 저장 ${fmtDateTime(now)}`;
      toast('저장했습니다.');
    } catch (e) {
      $('#st-err').textContent = friendlyError(e);
    } finally {
      $('#st-save').disabled = false;
    }
  };
}

// ---------- 출결 (교사) ----------

const MARK_CLS = { 출석: 'm-ok', 지각: 'm-late', 조퇴: 'm-late', 결석: 'm-absent', 공결: 'm-excused' };
const MARK_ABBR = { 출석: '○', 지각: '지', 조퇴: '조', 결석: '×', 공결: '공' };

async function renderAttendance(selNo) {
  const teams = await fetchAllTeams();
  if (!teams.length) return page('<div class="card">팀이 없습니다. 대시보드에서 먼저 팀을 만드세요.</div>', 'attendance');
  const today = todayStr();
  const maxNo = Math.max(...teams.map(t => t.sessions.length));
  const ref = teams.find(t => t.sessions.length === maxNo).sessions;
  const no = ref.some(s => s.no === selNo) ? selNo : ([...ref].reverse().find(s => s.date <= today) || ref[0]).no;

  const teamCard = t => {
    const s = t.sessions.find(x => x.no === no);
    if (!s) return '';
    const a = t.attendance[no] || { marks: {}, notes: {} };
    const participants = t.logs[no]?.attendance || [];
    return `
      <div class="card att-card" data-team="${t.id}">
        <div class="section-title" style="margin:0 0 10px">
          <h2>${esc(t.name)} <span class="small muted">${fmtDate(s.date)}${a.updatedAt ? ` · 저장 ${fmtDateTime(a.updatedAt)}` : ' · 미입력'}</span></h2>
          <div class="actions">
            <button type="button" class="btn-sm" data-all="${t.id}">모두 출석</button>
            ${participants.length ? `<button type="button" class="btn-sm" data-fill="${t.id}" title="학생이 기록에 체크한 참여자는 출석, 나머지는 결석">기록 참여자로 채우기</button>` : ''}
          </div>
        </div>
        <div class="table-scroll"><table class="att-table"><tbody>
          ${t.members.map(m => `
            <tr data-sid="${esc(m.sid)}">
              <td class="nm">${esc(m.name)}<div class="small muted">${esc(m.sid)}</div></td>
              <td><div class="att-marks">${ATT_MARKS.map(k => `<label class="${MARK_CLS[k]}"><input type="radio" name="att-${t.id}-${esc(m.sid)}" value="${k}" ${a.marks?.[m.sid] === k ? 'checked' : ''}>${k}</label>`).join('')}</div></td>
              <td style="min-width:140px"><input type="text" data-note placeholder="비고" value="${esc(a.notes?.[m.sid] || '')}"></td>
            </tr>`).join('') || '<tr><td class="muted">팀원이 없습니다.</td></tr>'}
        </tbody></table></div>
      </div>`;
  };

  const summary = teams.map(t => `
    <h3 style="margin:18px 0 8px">${esc(t.name)}</h3>
    <div class="table-scroll"><table class="att-summary">
      <thead><tr><th>학생</th>${t.sessions.map(s => `<th class="c ${s.no === no ? 'now' : ''}">${s.no}</th>`).join('')}${ATT_MARKS.map(k => `<th class="c">${k}</th>`).join('')}</tr></thead>
      <tbody>${t.members.map(m => {
        const row = t.sessions.map(s => t.attendance[s.no]?.marks?.[m.sid] || '');
        return `<tr><td>${esc(m.name)}</td>${row.map(v => `<td class="c ${MARK_CLS[v] || ''}">${v ? MARK_ABBR[v] : ''}</td>`).join('')}${ATT_MARKS.map(k => `<td class="c">${row.filter(v => v === k).length || ''}</td>`).join('')}</tr>`;
      }).join('')}</tbody>
    </table></div>`).join('');

  page(`
    <div class="page-head">
      <div><h1>출결</h1><p class="muted small">차시를 고르고 학생별 출결을 체크한 뒤 [저장]하세요. 학생은 자기 출결만 볼 수 있습니다.</p></div>
      <div class="actions"><button class="btn-primary" id="att-save">${no}차시 출결 저장</button></div>
    </div>
    <div class="session-tabs">${ref.map(s => `<a href="#/attendance/${s.no}" class="${s.no === no ? 'active' : ''}">${s.no}차시<small>${fmtDate(s.date)}</small></a>`).join('')}</div>
    <div class="att-list">${teams.map(teamCard).join('')}</div>
    <p class="err" id="att-err"></p>
    <div class="section-title"><h2>출결 현황</h2><span class="legend">○ 출석 · 지 지각 · 조 조퇴 · × 결석 · 공 공결</span></div>
    ${summary}`, 'attendance');

  const list = $('.att-list');
  list.addEventListener('change', () => { state.dirty = true; });
  list.addEventListener('input', () => { state.dirty = true; });
  const setMark = (teamId, sid, k) => {
    const r = document.querySelector(`input[name="att-${teamId}-${sid}"][value="${k}"]`);
    if (r) r.checked = true;
  };
  $$('[data-all]').forEach(b => b.onclick = () => {
    const t = teams.find(x => x.id === b.dataset.all);
    t.members.forEach(m => setMark(t.id, m.sid, '출석'));
    state.dirty = true;
  });
  $$('[data-fill]').forEach(b => b.onclick = () => {
    const t = teams.find(x => x.id === b.dataset.fill);
    const p = t.logs[no]?.attendance || [];
    t.members.forEach(m => setMark(t.id, m.sid, p.includes(m.sid) ? '출석' : '결석'));
    state.dirty = true;
  });
  $('#att-save').onclick = async () => {
    const batch = writeBatch(db);
    const now = new Date().toISOString();
    for (const t of teams) {
      if (!t.sessions.some(s => s.no === no)) continue;
      const marks = {}, notes = {};
      for (const m of t.members) {
        const r = document.querySelector(`input[name="att-${t.id}-${m.sid}"]:checked`);
        if (r) marks[m.sid] = r.value;
        const note = document.querySelector(`.att-card[data-team="${t.id}"] tr[data-sid="${m.sid}"] [data-note]`).value.trim();
        if (note) notes[m.sid] = note.slice(0, 200);
      }
      batch.set(doc(db, 'teams', t.id, 'attendance', String(no)), { marks, notes, updatedAt: now });
    }
    $('#att-save').disabled = true;
    try {
      await batch.commit();
      state.dirty = false;
      toast(`${no}차시 출결을 저장했습니다.`);
      route();
    } catch (e) {
      $('#att-err').textContent = friendlyError(e);
      $('#att-save').disabled = false;
    }
  };
}

// ---------- 예산 ----------

async function renderBudgetOverview() {
  const teams = (await getDocs(collection(db, 'teams'))).docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
  const all = teams.map(t => ({ t, b: budgetOf(t) }));
  const tot = k => all.reduce((n, x) => n + x.b[k], 0);

  page(`
    <div class="page-head"><div><h1>예산</h1><p class="muted small">팀 한도 = 인원 × ${fmtWon(BUDGET_PER_PERSON)} · 팀 이름을 누르면 구매 내역을 관리합니다.</p></div></div>
    <div class="table-scroll"><table>
      <thead><tr><th>팀</th><th class="num">인원</th><th class="num">한도</th><th class="num">계획서 예산</th><th class="num">구매 완료</th><th class="num">구매 예정</th><th class="num">남은 예산</th><th>사용률</th></tr></thead>
      <tbody>${all.map(({ t, b }) => `
        <tr>
          <td><a href="#/team/${t.id}/budget"><b>${esc(t.name)}</b></a></td>
          <td class="num">${t.members.length}명</td>
          <td class="num">${fmtWon(b.limit)}</td>
          <td class="num ${b.planned > b.limit ? 'over' : ''}">${fmtWon(b.planned)}</td>
          <td class="num">${fmtWon(b.spent)}</td>
          <td class="num">${fmtWon(b.pending)}</td>
          <td class="num ${b.remaining < 0 ? 'over' : ''}"><b>${fmtWon(b.remaining)}</b></td>
          <td style="min-width:140px">${budgetBar(b)}</td>
        </tr>`).join('')}
        <tr><td><b>합계</b></td><td class="num">${teams.reduce((n, t) => n + t.members.length, 0)}명</td>
          <td class="num"><b>${fmtWon(tot('limit'))}</b></td><td class="num">${fmtWon(tot('planned'))}</td>
          <td class="num">${fmtWon(tot('spent'))}</td><td class="num">${fmtWon(tot('pending'))}</td>
          <td class="num"><b>${fmtWon(tot('remaining'))}</b></td><td></td></tr>
      </tbody>
    </table></div>
    <p class="small muted" style="margin-top:10px">남은 예산 = 한도 − 구매 완료 − 구매 예정. 계획서 예산이 한도를 넘으면 빨간색으로 표시됩니다.</p>`, 'budget');
}

async function renderTeamBudget(teamId) {
  const { team } = await fetchTeam(teamId);
  const isTeacher = state.me.role === 'teacher';
  const rows = structuredClone(team.purchases || []);
  const STATUSES = ['구매예정', '구매완료'];

  const summaryHtml = b => `
    <div class="stats">
      <div class="stat"><div class="num">${fmtWon(b.limit)}</div><div class="lbl">팀 한도 (${team.members.length}명 × ${fmtWon(BUDGET_PER_PERSON)})</div></div>
      <div class="stat"><div class="num">${fmtWon(b.spent)}</div><div class="lbl">구매 완료</div></div>
      <div class="stat"><div class="num">${fmtWon(b.pending)}</div><div class="lbl">구매 예정</div></div>
      <div class="stat ${b.remaining < 0 ? 'alert' : ''}"><div class="num">${fmtWon(b.remaining)}</div><div class="lbl">${b.remaining < 0 ? '⚠ 한도 초과' : '남은 예산 (예정 포함)'}</div></div>
    </div>
    <div style="margin-top:12px">${budgetBar(b)}</div>`;

  const editRow = (p, i) => `
    <tr data-i="${i}">
      <td style="width:150px"><input type="date" data-p="date" value="${esc(p.date || '')}"></td>
      <td><input type="text" data-p="item" value="${esc(p.item)}" placeholder="품목"></td>
      <td><input type="text" data-p="use" value="${esc(p.use)}" placeholder="용도"></td>
      <td style="width:76px"><input type="number" data-p="qty" min="0" value="${p.qty ?? 1}"></td>
      <td style="width:110px"><input type="number" data-p="unitPrice" min="0" value="${p.unitPrice || ''}"></td>
      <td class="num amt" style="width:100px">${fmtWon(p.amount)}</td>
      <td style="width:100px"><input type="text" data-p="vendor" value="${esc(p.vendor)}"></td>
      <td style="width:110px"><select data-p="status">${STATUSES.map(st => `<option ${p.status === st ? 'selected' : ''}>${st}</option>`).join('')}</select></td>
      <td><input type="text" data-p="note" value="${esc(p.note)}" placeholder="비고"></td>
      <td style="width:56px"><button type="button" class="btn-sm btn-danger" data-del="${i}">삭제</button></td>
    </tr>`;
  const viewRow = p => `
    <tr><td>${esc(p.date)}</td><td>${esc(p.item)}</td><td>${esc(p.use)}</td><td class="num">${p.qty ?? ''}</td>
      <td class="num">${p.unitPrice ? fmtWon(p.unitPrice) : ''}</td><td class="num">${fmtWon(p.amount)}</td>
      <td>${esc(p.vendor)}</td><td><span class="badge ${p.status === '구매완료' ? 'st-approved' : 'st-draft'}">${esc(p.status)}</span></td><td>${esc(p.note)}</td></tr>`;

  const collect = () => {
    $$('#b-rows tr[data-i]').forEach(tr => {
      const p = rows[tr.dataset.i];
      tr.querySelectorAll('[data-p]').forEach(inp => {
        const k = inp.dataset.p;
        p[k] = ['qty', 'unitPrice'].includes(k) ? Math.max(0, Math.round(Number(inp.value) || 0)) : inp.value.trim();
      });
      p.amount = p.qty * p.unitPrice;
    });
  };
  const recalc = () => {
    collect();
    $$('#b-rows tr[data-i]').forEach(tr => { tr.querySelector('.amt').textContent = fmtWon(rows[tr.dataset.i].amount); });
    $('#b-summary').innerHTML = summaryHtml(budgetOf({ ...team, purchases: rows }));
  };

  const render = () => {
    const plan = team.budget || [];
    page(`
      <div class="crumb"><a href="${isTeacher ? '#/budget' : `#/team/${team.id}`}">${isTeacher ? '예산' : '차시 기록'}</a> › ${esc(team.name)}</div>
      <div class="page-head"><div><h1>예산 · 구매 내역</h1><p class="muted small">${esc(team.name)}${isTeacher ? '' : ' · 구매 내역은 선생님이 기록합니다.'}</p></div>
        ${isTeacher ? '<div class="actions"><button class="btn-primary" id="b-save">저장</button></div>' : ''}</div>
      <div id="b-summary">${summaryHtml(budgetOf({ ...team, purchases: rows }))}</div>

      <div class="section-title"><h2>구매 내역</h2>
        ${isTeacher ? `<div class="actions"><button class="btn-sm" id="b-add">＋ 항목 추가</button>${plan.length ? '<button class="btn-sm" id="b-import">계획서 예산에서 가져오기</button>' : ''}</div>` : ''}</div>
      <div class="table-scroll"><table class="${isTeacher ? 'edit-table' : ''}">
        <thead><tr><th>구매일</th><th>품목</th><th>용도</th><th class="num">수량</th><th class="num">단가</th><th class="num">금액</th><th>구매처</th><th>상태</th><th>비고</th>${isTeacher ? '<th></th>' : ''}</tr></thead>
        <tbody id="b-rows">${rows.length ? rows.map(isTeacher ? editRow : viewRow).join('') : `<tr><td colspan="10" class="muted">아직 구매 내역이 없습니다.</td></tr>`}</tbody>
      </table></div>
      <p class="err" id="b-err"></p>

      ${plan.length ? `
        <div class="section-title"><h2>참고: 계획서 예산 (신청 당시)</h2></div>
        <div class="table-scroll"><table>
          <thead><tr><th>항목</th><th>용도</th><th>단가</th><th class="num">합계</th><th>구매처</th></tr></thead>
          <tbody>${plan.map(p => `<tr><td>${esc(p.item)}</td><td>${esc(p.use)}</td><td>${esc(p.unit)}</td><td class="num">${fmtWon(p.total)}</td><td>${esc(p.vendor)}</td></tr>`).join('')}</tbody>
        </table></div>` : ''}`, 'budget');

    if (!isTeacher) return;
    $('#b-rows').addEventListener('input', () => { recalc(); state.dirty = true; });
    $('#b-rows').addEventListener('change', () => { recalc(); state.dirty = true; });
    const change = fn => () => { collect(); fn(); render(); state.dirty = true; };
    $('#b-add').onclick = change(() => rows.push({ date: todayStr(), item: '', use: '', qty: 1, unitPrice: 0, amount: 0, vendor: '', status: '구매예정', note: '' }));
    if ($('#b-import')) {
      $('#b-import').onclick = change(() => plan.forEach(p => rows.push({
        date: '', item: p.item, use: p.use, qty: 1, unitPrice: p.total || 0, amount: p.total || 0, vendor: p.vendor, status: '구매예정', note: p.unit,
      })));
    }
    $$('[data-del]').forEach(b => b.onclick = change(() => rows.splice(Number(b.dataset.del), 1)));
    $('#b-save').onclick = async () => {
      collect();
      $('#b-save').disabled = true;
      try {
        await updateDoc(doc(db, 'teams', team.id), { purchases: rows.filter(p => p.item) });
        state.dirty = false;
        toast('구매 내역을 저장했습니다.');
        route();
      } catch (e) {
        $('#b-err').textContent = friendlyError(e);
        $('#b-save').disabled = false;
      }
    };
  };
  render();
}

// ---------- 계획서 보기 ----------

async function renderInfo(teamId) {
  const { team } = await fetchTeam(teamId);
  const isTeacher = state.me.role === 'teacher';
  const leader = team.members.find(m => m.sid === team.leaderSid);
  const total = team.budget.reduce((n, b) => n + (b.total || 0), 0);

  page(`
    <div class="crumb"><a href="${isTeacher ? '#/dashboard' : `#/team/${team.id}`}">${isTeacher ? '대시보드' : '차시 기록'}</a> › 계획서</div>
    <div class="page-head"><div><h1>주제 탐구 프로젝트 계획서</h1><p class="muted small">${esc(team.name)}</p></div>
      <div class="actions"><a class="btn" href="#/team/${team.id}">차시 기록 보기</a>${isTeacher ? `<a class="btn btn-primary" href="#/team/${team.id}/edit">편집</a>` : ''}</div></div>

    <div class="card"><dl class="info-grid">
      <dt>주제</dt><dd><b>${esc(team.topic)}</b></dd>
      <dt>목적 및 취지</dt><dd>${esc(team.purpose)}</dd>
      <dt>기간</dt><dd>${team.sessions.length ? `${fmtDate(team.sessions[0].date)} ~ ${fmtDate(team.sessions[team.sessions.length - 1].date)}` : ''} · ${esc(team.time)}</dd>
      <dt>장소</dt><dd>${esc(team.place)}</dd>
      <dt>팀장</dt><dd>${leader ? `${esc(leader.name)} (${esc(leader.sid)})` : '-'}</dd>
      <dt>주의사항</dt><dd>${esc(team.caution) || '<span class="muted">-</span>'}</dd>
    </dl></div>

    <div class="section-title"><h2>팀원</h2></div>
    <div class="table-scroll"><table>
      <thead><tr><th>학번</th><th>이름</th><th>역할·담당 분야</th></tr></thead>
      <tbody>${team.members.map(m => `<tr><td>${esc(m.sid)}</td><td>${m.sid === team.leaderSid ? '👑 ' : ''}${esc(m.name)}</td><td>${esc(m.role) || '<span class="muted">-</span>'}</td></tr>`).join('')}</tbody>
    </table></div>

    <div class="section-title"><h2>차시별 활동 계획</h2></div>
    <div class="table-scroll"><table>
      <thead><tr><th>차시</th><th>날짜</th><th>활동 내용</th><th>실험 계획</th></tr></thead>
      <tbody>${team.sessions.map(s => `<tr><td>${s.no}</td><td style="white-space:nowrap">${fmtDate(s.date)}</td><td>${esc(s.plan)}</td><td class="small">${esc(s.experiment) || '<span class="muted">-</span>'}</td></tr>`).join('')}</tbody>
    </table></div>

    <div class="section-title"><h2>예산 사용 계획</h2><span class="muted small">팀 한도 ${team.members.length}명 × ${fmtWon(BUDGET_PER_PERSON)} = <b>${fmtWon(team.members.length * BUDGET_PER_PERSON)}</b> · <a href="#/team/${team.id}/budget">구매 내역 보기</a></span></div>
    <div class="table-scroll"><table>
      <thead><tr><th>항목</th><th>용도</th><th>단가</th><th style="text-align:right">합계(원)</th><th>구매처</th></tr></thead>
      <tbody>${team.budget.length ? team.budget.map(b => `<tr><td>${esc(b.item)}</td><td>${esc(b.use)}</td><td>${esc(b.unit)}</td><td style="text-align:right">${won(b.total)}</td><td>${esc(b.vendor)}</td></tr>`).join('')
        + `<tr><td colspan="3"><b>합계</b></td><td style="text-align:right"><b>${won(total) || 0}</b></td><td></td></tr>`
        : '<tr><td colspan="5" class="muted">예산 사용 계획 없음</td></tr>'}</tbody>
    </table></div>`, 'info');
}

// ---------- 계획서 편집 (교사) ----------

async function renderEdit(teamId) {
  const { team } = await fetchTeam(teamId);
  const draft = structuredClone(team);

  const memberRows = () => draft.members.map((m, i) => `
    <tr data-i="${i}">
      <td style="width:50px;text-align:center"><input type="radio" name="leader" value="${i}" ${m.sid && m.sid === draft.leaderSid ? 'checked' : ''} title="팀장"></td>
      <td style="width:110px"><input type="text" data-m="sid" value="${esc(m.sid)}" placeholder="학번"></td>
      <td style="width:120px"><input type="text" data-m="name" value="${esc(m.name)}" placeholder="이름"></td>
      <td><input type="text" data-m="role" value="${esc(m.role)}" placeholder="역할·담당 분야"></td>
      <td style="width:60px"><button type="button" class="btn-sm btn-danger" data-del-member="${i}">삭제</button></td>
    </tr>`).join('');

  const sessionRows = () => draft.sessions.map((s, i) => `
    <tr data-i="${i}">
      <td style="width:50px;text-align:center">${i + 1}</td>
      <td style="width:160px"><input type="date" data-s="date" value="${esc(s.date)}"></td>
      <td><textarea data-s="plan" rows="2">${esc(s.plan)}</textarea></td>
      <td><textarea data-s="experiment" rows="2" placeholder="실험 없으면 비워 두기">${esc(s.experiment)}</textarea></td>
    </tr>`).join('');

  const budgetRows = () => draft.budget.map((b, i) => `
    <tr data-i="${i}">
      <td><input type="text" data-b="item" value="${esc(b.item)}"></td>
      <td><input type="text" data-b="use" value="${esc(b.use)}"></td>
      <td style="width:150px"><input type="text" data-b="unit" value="${esc(b.unit)}" placeholder="예: 18,000×2"></td>
      <td style="width:120px"><input type="number" data-b="total" value="${b.total || ''}" min="0"></td>
      <td style="width:100px"><input type="text" data-b="vendor" value="${esc(b.vendor)}"></td>
      <td style="width:60px"><button type="button" class="btn-sm btn-danger" data-del-budget="${i}">삭제</button></td>
    </tr>`).join('');

  // 현재 화면의 입력값을 draft에 반영한다 (행 추가·삭제·저장 전에 호출).
  const collect = () => {
    for (const k of ['name', 'topic', 'purpose', 'place', 'time', 'caution']) draft[k] = $(`#e-${k}`).value;
    $$('#members tr[data-i]').forEach(tr => {
      const m = draft.members[tr.dataset.i];
      tr.querySelectorAll('[data-m]').forEach(inp => {
        m[inp.dataset.m] = inp.value.trim();
      });
    });
    const leaderIdx = $('input[name=leader]:checked')?.value;
    draft.leaderSid = leaderIdx != null ? draft.members[leaderIdx]?.sid || '' : '';
    $$('#sessions tr[data-i]').forEach(tr => {
      const s = draft.sessions[tr.dataset.i];
      tr.querySelectorAll('[data-s]').forEach(inp => { s[inp.dataset.s] = inp.value; });
    });
    $$('#budget tr[data-i]').forEach(tr => {
      const b = draft.budget[tr.dataset.i];
      tr.querySelectorAll('[data-b]').forEach(inp => { b[inp.dataset.b] = inp.dataset.b === 'total' ? Math.max(0, Math.round(Number(inp.value) || 0)) : inp.value; });
    });
  };

  const render = () => {
    page(`
      <div class="crumb"><a href="#/dashboard">대시보드</a> › <a href="#/team/${team.id}">${esc(team.name)}</a> › 계획서 편집</div>
      <div class="page-head"><h1>계획서 편집</h1></div>
      <form id="edit-form">
        <div class="card">
          <div class="two-col">
            <div class="field"><label for="e-name">팀명</label><input type="text" id="e-name" value="${esc(draft.name)}"></div>
            <div class="field"><label for="e-place">장소</label><input type="text" id="e-place" value="${esc(draft.place)}"></div>
          </div>
          <div class="field"><label for="e-topic">주제</label><input type="text" id="e-topic" value="${esc(draft.topic)}"></div>
          <div class="field"><label for="e-purpose">목적 및 취지</label><textarea id="e-purpose" rows="3">${esc(draft.purpose)}</textarea></div>
          <div class="two-col">
            <div class="field"><label for="e-time">시간</label><input type="text" id="e-time" value="${esc(draft.time)}"></div>
            <div class="field"><label for="e-caution">활동 시 주의사항 <span class="hint">학생 화면 상단에 표시</span></label><input type="text" id="e-caution" value="${esc(draft.caution)}"></div>
          </div>
        </div>

        <div class="section-title"><h2>팀원</h2><span class="muted small">학생은 여기 적힌 <b>학번 + 이름</b>으로 로그인합니다. 이름을 고치거나 명단에서 빼면 그 학생의 기존 로그인은 끊깁니다.</span></div>
        <div class="table-scroll"><table class="edit-table">
          <thead><tr><th>팀장</th><th>학번</th><th>이름</th><th>역할</th><th></th></tr></thead>
          <tbody id="members">${memberRows()}</tbody></table></div>
        <p><button type="button" class="btn-sm" id="add-member">＋ 팀원 추가</button></p>

        <div class="section-title"><h2>차시 계획</h2></div>
        <div class="table-scroll"><table class="edit-table">
          <thead><tr><th>차시</th><th>날짜</th><th>활동 내용</th><th>실험 계획</th></tr></thead>
          <tbody id="sessions">${sessionRows()}</tbody></table></div>

        <div class="section-title"><h2>예산 사용 계획</h2></div>
        <div class="table-scroll"><table class="edit-table">
          <thead><tr><th>항목</th><th>용도</th><th>단가</th><th>합계(원)</th><th>구매처</th><th></th></tr></thead>
          <tbody id="budget">${budgetRows()}</tbody></table></div>
        <p><button type="button" class="btn-sm" id="add-budget">＋ 항목 추가</button></p>

        <div class="form-actions">
          <span class="grow"></span>
          <a class="btn" href="#/team/${team.id}/info">취소</a>
          <button type="submit" class="btn-primary">저장</button>
        </div>
        <p class="err" id="edit-err"></p>
      </form>`, 'dashboard');

    const change = fn => () => { collect(); fn(); render(); state.dirty = true; };
    $('#edit-form').addEventListener('input', () => { state.dirty = true; });
    $('#add-member').onclick = change(() => draft.members.push({ sid: '', name: '', role: '' }));
    $('#add-budget').onclick = change(() => draft.budget.push({ item: '', use: '', unit: '', total: 0, vendor: '' }));
    $$('[data-del-member]').forEach(b => b.onclick = change(() => draft.members.splice(Number(b.dataset.delMember), 1)));
    $$('[data-del-budget]').forEach(b => b.onclick = change(() => draft.budget.splice(Number(b.dataset.delBudget), 1)));
    $('#edit-form').onsubmit = async e => {
      e.preventDefault();
      collect();
      const submitBtn = e.target.querySelector('button[type=submit]');
      submitBtn.disabled = true;
      try {
        await saveTeam(team, draft);
        state.dirty = false;
        toast('계획서를 저장했습니다.');
        location.hash = `#/team/${team.id}/info`;
      } catch (err) {
        $('#edit-err').textContent = friendlyError(err);
        submitBtn.disabled = false;
      }
    };
  };
  render();
}

// ---------- 접속 안내 (교사, 인쇄용) ----------

async function renderPins() {
  const teams = (await getDocs(collection(db, 'teams'))).docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
  const url = location.origin + location.pathname;
  // 로그인은 roster 문서와 대조하므로, 실제 로그인에 쓰이는 값을 그대로 보여 준다.
  const roster = {};
  (await getDocs(collection(db, 'roster'))).forEach(d => { roster[d.id] = d.data(); });
  page(`
    <div class="page-head no-print">
      <div><h1>학생 접속 안내</h1><p class="muted small">학생은 아래 주소에서 <b>학번과 이름</b>을 입력하면 들어옵니다. 아래 적힌 값과 <b>똑같이</b> 입력해야 로그인됩니다.</p></div>
      <div class="actions"><button class="btn-primary" onclick="window.print()">🖨 인쇄</button></div>
    </div>
    <div class="card qr-card">
      <img src="qr.png" alt="접속 주소 QR 코드" width="220" height="220">
      <div>
        <h2>휴대폰으로 접속하기</h2>
        <ol class="qr-steps">
          <li>카메라로 QR 코드를 찍습니다.</li>
          <li>학번과 이름을 입력하고 [로그인]을 누릅니다.</li>
          <li>차시를 골라 그날 한 활동을 적고 [제출]합니다.</li>
        </ol>
        <p class="qr-url">${esc(url)}</p>
      </div>
    </div>
    ${teams.map(t => `
      <div class="section-title"><h2>${esc(t.name)}</h2></div>
      <div class="chips">${t.members.map(m => {
        const r = roster[m.sid];
        const bad = !r ? '명단 없음' : r.name !== m.name ? `로그인 이름: ${r.name}` : '';
        return `<span class="chip ${bad ? 'chip-warn' : ''}"><b>${esc(m.sid)}</b> ${esc(m.name)}${bad ? ` ⚠ ${esc(bad)}` : ''} <a class="no-print" href="#/preview/${t.id}/${esc(m.sid)}">화면 보기</a></span>`;
      }).join('') || '<span class="muted">팀원 없음</span>'}</div>`).join('')}
    <p class="small muted no-print" style="margin-top:20px">※ 접속코드 없이 명단의 학번·이름으로 들어갑니다. 같은 반 학생은 서로 알 수 있으니, 기록은 선생님이 확인해 주세요.</p>`, 'pins');
}

// ---------- 설정 (교사) ----------

function renderSettings() {
  page(`
    <div class="page-head"><h1>설정</h1></div>
    <div class="card" style="max-width:480px">
      <h2 style="margin-bottom:14px">교사 비밀번호 변경</h2>
      <form id="pw-form">
        <div class="field"><label for="pw-cur">현재 비밀번호</label><input type="password" id="pw-cur" autocomplete="current-password" required></div>
        <div class="field"><label for="pw-next">새 비밀번호 <span class="hint">6자 이상</span></label><input type="password" id="pw-next" minlength="6" autocomplete="new-password" required></div>
        <button class="btn-primary" type="submit">변경</button>
        <p class="err" id="pw-err"></p>
      </form>
    </div>
    <div class="card" style="max-width:480px">
      <h2 style="margin-bottom:8px">테스트 학생 계정</h2>
      <p class="small muted">학생 화면을 직접 로그인해서 확인할 때 씁니다. 학번 <b>test</b>, 이름 <b>test</b>로 로그인하는 학생 한 명과 ‘테스트 팀’을 만듭니다. 대시보드에도 ‘테스트 팀’이 보이니 확인이 끝나면 삭제하세요.</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn" id="test-make">테스트 계정 만들기</button><button class="btn btn-danger" id="test-del">테스트 계정·팀 삭제</button></div>
      <p class="err" id="test-err"></p>
    </div>
    <div class="card" style="max-width:480px">
      <h2 style="margin-bottom:8px">데이터</h2>
      <p class="small muted">모든 기록은 Firebase Firestore에 저장됩니다. 학기 말에는 CSV로 내려받아 보관하세요.</p>
      <button class="btn" id="csv">⬇ 전체 기록 CSV 내려받기 (엑셀용)</button>
    </div>`, 'settings');

  $('#csv').onclick = async () => downloadCsv(await fetchAllTeams());
  // 테스트 학생: 실제 학생과 같은 방식(명단 대조)으로 로그인되는 가짜 팀원 한 명
  const TEST = { team: 'test-team', sid: 'test', name: 'test' };
  $('#test-make').onclick = async () => {
    $('#test-err').textContent = '';
    try {
      const r = await getDoc(doc(db, 'roster', TEST.sid));
      if (r.exists() && r.data().teamId !== TEST.team) throw new Error('학번 test가 이미 다른 팀에 있습니다.');
      const batch = writeBatch(db);
      batch.set(doc(db, 'teams', TEST.team), {
        name: '테스트 팀', topic: '테스트용 탐구 주제', purpose: '', place: '', time: '', leaderSid: TEST.sid, caution: '',
        members: [{ sid: TEST.sid, name: TEST.name, role: '' }], budget: [], sessions: makeSessions(), order: 999,
      }, { merge: true });
      batch.set(doc(db, 'roster', TEST.sid), { name: TEST.name, teamId: TEST.team });
      await batch.commit();
      toast('만들었습니다. 로그아웃한 뒤 학생 탭에서 학번 test, 이름 test로 로그인하세요.');
    } catch (e) {
      $('#test-err').textContent = friendlyError(e);
    }
  };
  $('#test-del').onclick = async () => {
    if (!confirm('테스트 팀과 그 팀의 보고서·포스터를 모두 지울까요?')) return;
    $('#test-err').textContent = '';
    try {
      const batch = writeBatch(db);
      for (const sub of ['poster', 'reports', 'logs', 'attendance']) {
        (await getDocs(collection(db, 'teams', TEST.team, sub))).forEach(d => batch.delete(d.ref));
      }
      batch.delete(doc(db, 'teams', TEST.team));
      batch.delete(doc(db, 'roster', TEST.sid));
      await batch.commit();
      toast('테스트 계정과 팀을 지웠습니다.');
    } catch (e) {
      $('#test-err').textContent = friendlyError(e);
    }
  };
  $('#pw-form').onsubmit = async e => {
    e.preventDefault();
    try {
      const user = auth.currentUser;
      await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, $('#pw-cur').value));
      await updatePassword(user, $('#pw-next').value);
      toast('비밀번호를 변경했습니다.');
      e.target.reset();
      $('#pw-err').textContent = '';
    } catch (err) {
      $('#pw-err').textContent = friendlyError(err);
    }
  };
}

// ---------- 시작 ----------

if (!CONFIGURED) {
  renderSetupNeeded();
} else {
  onAuthStateChanged(auth, async user => {
    if (state.linking) return;
    state.me = await resolveMe(user);
    state.ready = true;
    route();
  });
}
