import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { io } from 'socket.io-client';
import './style.css';

const API = import.meta.env.VITE_API_URL || 'http://localhost:4000';
const socket = io(API, { autoConnect: true, reconnection: true });

function readStoredUser() {
  try { return JSON.parse(localStorage.getItem('user') || 'null'); }
  catch { localStorage.removeItem('user'); return null; }
}

function App() {
  const [token, setToken] = useState(() => localStorage.getItem('token') || '');
  const [user, setUser] = useState(readStoredUser);
  const [match, setMatch] = useState(null);
  const [balls, setBalls] = useState([]);
  const [chat, setChat] = useState([]);
  const [leader, setLeader] = useState([]);
  const [message, setMessage] = useState('');
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [notice, setNotice] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [signup, setSignup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [simRunning, setSimRunning] = useState(false);

  const headers = useCallback(() => ({
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  }), [token]);

  const request = useCallback(async (path, options = {}) => {
    const response = await fetch(`${API}${path}`, { ...options, headers: { ...headers(), ...(options.headers || {}) } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
  }, [headers]);

  const load = useCallback(async () => {
    try {
      const matches = await request('/api/matches');
      const current = matches[0];
      setMatch(current || null);
      if (!current) return;
      const [ballRows, leaderboard, messages] = await Promise.all([
        request(`/api/matches/${current.id}/balls`),
        request(`/api/matches/${current.id}/leaderboard`),
        request(`/api/matches/${current.id}/chat`)
      ]);
      setBalls(ballRows.slice(-40));
      setLeader(leaderboard);
      setChat(messages.slice(-30));
    } catch (error) { setNotice(`${error.message}. Check the API and refresh.`); }
  }, [request]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!match?.id) return undefined;
    const matchId = match.id;
    const update = payload => {
      setMatch(payload.match);
      setBalls(old => [...old, payload.ball].slice(-40));
      if (payload.match.legal_balls % 6 === 0) {
        request(`/api/matches/${matchId}/leaderboard`).then(setLeader).catch(() => {});
      }
    };
    const commentaryUpdate = payload => {
      setBalls(old => old.map(ball => ball.id === payload.id ? { ...ball, commentary: payload.commentary } : ball));
    };
    const chatUpdate = item => setChat(old => [...old.filter(m => m.id !== item.id), item].slice(-30));
    socket.emit('match:join', matchId);
    socket.on('match:update', update);
    socket.on('ball:commentary', commentaryUpdate);
    socket.on('chat:new', chatUpdate);
    return () => {
      socket.off('match:update', update);
      socket.off('ball:commentary', commentaryUpdate);
      socket.off('chat:new', chatUpdate);
      socket.emit('match:leave', matchId);
    };
  }, [match?.id, request]);

  async function account(event) {
    event.preventDefault(); setBusy(true);
    try {
      const data = await request(`/api/auth/${signup ? 'signup' : 'login'}`, {
        method: 'POST', body: JSON.stringify({ name, email, password })
      });
      setToken(data.token); setUser(data.user);
      localStorage.setItem('token', data.token);
      localStorage.setItem('user', JSON.stringify(data.user));
      setNotice(`Welcome ${data.user.name}`);
      setPassword('');
    } catch (error) { setNotice(error.message); }
    finally { setBusy(false); }
  }

  async function predict(bucket) {
    try { await request(`/api/matches/${match.id}/predictions`, { method: 'POST', body: JSON.stringify({ bucket }) }); setNotice('Prediction submitted.'); }
    catch (error) { setNotice(error.message); }
  }

  async function sendChat(event) {
    event.preventDefault();
    try { await request(`/api/matches/${match.id}/chat`, { method: 'POST', body: JSON.stringify({ message }) }); setMessage(''); }
    catch (error) { setNotice(error.message); }
  }

  async function ask(event) {
    event.preventDefault(); setBusy(true); setAnswer('Thinking…');
    try { const data = await request(`/api/matches/${match.id}/ask`, { method: 'POST', body: JSON.stringify({ question }) }); setAnswer(data.answer); }
    catch (error) { setAnswer(error.message); }
    finally { setBusy(false); }
  }

  async function toggleSimulator() {
    try {
      const path = `/api/matches/${match.id}/simulate${simRunning ? '/stop' : ''}`;
      const data = await request(path, { method: 'POST' });
      setSimRunning(!simRunning); setNotice(data.message);
    } catch (error) { setNotice(error.message); }
  }

  function logout() {
    localStorage.removeItem('token'); localStorage.removeItem('user');
    setToken(''); setUser(null); setNotice('You have been logged out.');
  }

  const overs = match ? `${Math.floor(match.legal_balls / 6)}.${match.legal_balls % 6}` : '0.0';

  return <div className="app">
    <header><div className="brand"><span className="logo">🏏</span><div><b>KRIKBUZZ <em>LIVE</em></b><small>AI CRICKET MATCH CENTRE</small></div></div>
      <div className="user">{user ? <><span>{user.name} · {user.role}</span><button className="ghost" onClick={logout}>Logout</button></> : <span>LIVE • DEMO</span>}</div>
    </header>
    <main>
      <section className="hero"><div className={`live ${match?.status === 'COMPLETED' ? 'completed' : ''}`}><i/> {match?.status === 'COMPLETED' ? 'MATCH COMPLETED' : 'LIVE MATCH'}</div><h1>{match?.title || 'Loading match…'}</h1><p>Every ball. Every moment. Powered by AI.</p>
        <div className="score"><div><small>{match?.team_a || 'HOME'}</small><strong>{match ? `${match.runs}/${match.wickets}` : '—'}</strong><span>{overs} overs</span></div><div className="vs">VS</div><div><small>{match?.team_b || 'AWAY'}</small><strong>—</strong><span>Yet to bat</span></div></div>
        <div className="hero-foot">Demo match · Ball-by-ball simulator</div>
      </section>
      {notice && <div className="notice" role="status">{notice}<button className="notice-close" aria-label="Dismiss notice" onClick={() => setNotice('')}>×</button></div>}
      <div className="grid">
        <section className="panel"><div className="panel-head"><h2>Ball-by-ball</h2><span className="pill">LIVE FEED</span></div>
          {balls.length ? <div className="balls">{[...balls].reverse().map(ball => <div className="ball" key={ball.id}><b>{ball.over_number}.{ball.ball_number}</b><span className={ball.wicket ? 'wicket' : ball.runs >= 4 ? 'boundary' : ''}>{ball.wicket ? 'WICKET' : ball.runs === 0 ? '•' : ball.runs}</span><p>{ball.commentary || `${ball.runs} runs`}</p></div>)}</div> : <p className="muted">No deliveries yet. An admin can start the simulator.</p>}
        </section>
        <section className="panel"><div className="panel-head"><h2>Over prediction</h2><span className="pill">FAN ZONE</span></div><p className="muted">Predict total runs in the next over. One prediction per over.</p>
          <div className="choices">{['0-5', '6-10', '11+'].map(bucket => <button key={bucket} disabled={!user || !match} onClick={() => predict(bucket)}>{bucket} runs</button>)}</div>
          <h3>Leaderboard</h3>{leader.length ? leader.map((item, index) => <div className="rank" key={item.id}><span>#{index + 1}　{item.name}</span><b>{item.points} pts</b></div>) : <p className="muted">Predictions will appear here.</p>}
          {user?.role === 'admin' && match?.status === 'LIVE' && <div className="admin"><button onClick={toggleSimulator}>{simRunning ? '■ Stop ball simulator' : '▶ Start ball simulator'}</button></div>}
        </section>
        <section className="panel"><div className="panel-head"><h2>Ask the Match</h2><span className="pill ai">AI ASSISTANT</span></div><form onSubmit={ask}><input value={question} onChange={event => setQuestion(event.target.value)} placeholder="e.g. What is the current score?" maxLength={500} required/><button disabled={busy || !match}>Ask AI</button></form>{answer && <div className="answer" aria-live="polite">{answer}</div>}</section>
        <section className="panel"><div className="panel-head"><h2>Fan chat</h2><span className="pill">COMMUNITY</span></div><div className="chatlist">{chat.length ? chat.map(item => <p key={item.id}><b>{item.name}:</b> {item.message}</p>) : <p className="muted">No messages yet. Start the conversation.</p>}</div><form onSubmit={sendChat}><input value={message} onChange={event => setMessage(event.target.value)} placeholder={user ? 'Share your thoughts…' : 'Login to chat'} disabled={!user} maxLength={300} required/><button disabled={!user || !message.trim()}>Send</button></form><small className="muted">Maximum 5 messages per 10 seconds.</small></section>
      </div>
      <section className="panel auth"><div><h2>{user ? 'You are signed in' : 'Join the match'}</h2><p className="muted">Sign in to predict and chat with other fans.</p></div>
        {!user && <><form onSubmit={account}>{signup && <input value={name} onChange={event => setName(event.target.value)} placeholder="Your name" minLength={2} maxLength={50} required/>}<input type="email" value={email} onChange={event => setEmail(event.target.value)} placeholder="Email" required/><input type="password" value={password} onChange={event => setPassword(event.target.value)} placeholder="Password (8+ characters)" minLength={8} required/><button disabled={busy}>{busy ? 'Please wait…' : signup ? 'Create account' : 'Login'}</button></form><button className="ghost" onClick={() => setSignup(!signup)}>{signup ? 'Have an account? Login' : 'New fan? Sign up'}</button></>}
      </section>
    </main>
    <footer>© 2026 Krikbuzz Live · Built for cricket fans</footer>
  </div>;
}

createRoot(document.getElementById('root')).render(<App/>);
