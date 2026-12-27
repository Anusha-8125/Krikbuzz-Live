import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { pool, initDb } from './db.js';
import { commentary, askMatch } from './ai.js';

const app = express();
const httpServer = createServer(app);
const origins = (process.env.CLIENT_ORIGIN || 'http://localhost:5173').split(',').map(x => x.trim());
app.use(cors({ origin: origins, credentials: true }));
app.use(express.json({ limit: '32kb' }));
const io = new Server(httpServer, { cors: { origin: origins, credentials: true } });
const JWT_SECRET = process.env.JWT_SECRET;
if (process.env.NODE_ENV === 'production' && (!JWT_SECRET || JWT_SECRET.length < 32)) {
  throw new Error('JWT_SECRET must be set to a random value of at least 32 characters in production.');
}
if (!JWT_SECRET || JWT_SECRET.length < 32) console.warn('WARNING: Set JWT_SECRET to a random value of at least 32 characters.');
const secret = JWT_SECRET || 'local-development-secret-change-this-32';

function auth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) throw new Error('Missing token');
    req.user = jwt.verify(header.slice(7), secret);
    next();
  } catch { res.status(401).json({ error: 'Please log in' }); }
}
const admin = (req, res, next) => req.user?.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' });
const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const timers = new Map();
const chatTimes = new Map();

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'Krikbuzz Live' }));

app.post('/api/auth/signup', asyncRoute(async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (name.length < 2 || name.length > 50 || !/^\S+@\S+\.\S+$/.test(email) || password.length < 8)
    return res.status(400).json({ error: 'Enter a valid name, email and password (at least 8 characters).' });
  const hash = await bcrypt.hash(password, 12);
  const result = await pool.query('INSERT INTO users(name,email,password_hash,role) VALUES($1,$2,$3,\'fan\') RETURNING id,name,email,role', [name, email, hash]);
  const user = result.rows[0];
  res.status(201).json({ token: jwt.sign(user, secret, { expiresIn: '7d' }), user });
}));

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const result = await pool.query('SELECT * FROM users WHERE email=$1', [email]);
  const row = result.rows[0];
  if (!row || !(await bcrypt.compare(password, row.password_hash))) return res.status(401).json({ error: 'Invalid email or password' });
  const user = { id: row.id, name: row.name, email: row.email, role: row.role };
  res.json({ token: jwt.sign(user, secret, { expiresIn: '7d' }), user });
}));

app.get('/api/matches', asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT * FROM matches ORDER BY created_at DESC');
  res.json(result.rows);
}));
app.get('/api/matches/:id/balls', asyncRoute(async (req, res) => {
  const since = Math.max(0, Number.parseInt(req.query.since || '0', 10) || 0);
  const result = await pool.query('SELECT * FROM balls WHERE match_id=$1 AND seq>$2 ORDER BY seq ASC LIMIT 500', [req.params.id, since]);
  res.json(result.rows);
}));

app.get('/api/matches/:id/chat', asyncRoute(async (req, res) => {
  const match = await pool.query('SELECT id FROM matches WHERE id=$1', [req.params.id]);
  if (!match.rowCount) return res.status(404).json({ error: 'Match not found' });
  const result = await pool.query(
    'SELECT id,name,message,created_at FROM chat_messages WHERE match_id=$1 ORDER BY id DESC LIMIT 30',
    [req.params.id]
  );
  res.json(result.rows.reverse());
}));

app.post('/api/matches/:id/predictions', auth, asyncRoute(async (req, res) => {
  const bucket = req.body.bucket;
  if (!['0-5', '6-10', '11+'].includes(bucket)) return res.status(400).json({ error: 'Choose 0-5, 6-10 or 11+.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const matchResult = await client.query('SELECT id,legal_balls,status FROM matches WHERE id=$1 FOR UPDATE', [req.params.id]);
    const match = matchResult.rows[0];
    if (!match) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Match not found' }); }
    if (match.status !== 'LIVE' || match.legal_balls % 6 !== 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Predictions are open only at the start of an over.' });
    }
    const overNumber = Math.floor(match.legal_balls / 6);
    const result = await client.query('INSERT INTO predictions(user_id,match_id,over_number,bucket) VALUES($1,$2,$3,$4) RETURNING *', [req.user.id, req.params.id, overNumber, bucket]);
    await client.query('COMMIT');
    res.status(201).json(result.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.get('/api/matches/:id/leaderboard', asyncRoute(async (req, res) => {
  const result = await pool.query(`SELECT u.id,u.name,COALESCE(SUM(ps.points),0)::int AS points
    FROM predictions p JOIN users u ON u.id=p.user_id
    LEFT JOIN prediction_scores ps ON ps.prediction_id=p.id
    WHERE p.match_id=$1 GROUP BY u.id,u.name ORDER BY points DESC,u.name ASC LIMIT 50`, [req.params.id]);
  res.json(result.rows);
}));

const blockedTerms = (process.env.BLOCKED_CHAT_TERMS || 'fuck,shit,bitch,asshole,idiot').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
app.post('/api/matches/:id/chat', auth, asyncRoute(async (req, res) => {
  const message = String(req.body.message || '').trim();
  if (!message || message.length > 300) return res.status(400).json({ error: 'Message must be 1-300 characters.' });
  const match = await pool.query('SELECT id FROM matches WHERE id=$1', [req.params.id]);
  if (!match.rowCount) return res.status(404).json({ error: 'Match not found' });
  const normalized = message.toLowerCase();
  if (blockedTerms.some(term => term && normalized.includes(term))) return res.status(422).json({ error: 'Message rejected by moderation.' });
  const now = Date.now();
  const recent = (chatTimes.get(req.user.id) || []).filter(t => now - t < 10000);
  if (recent.length >= 5) return res.status(429).json({ error: 'Maximum 5 messages per 10 seconds.' });
  recent.push(now); chatTimes.set(req.user.id, recent);
  const saved = await pool.query('INSERT INTO chat_messages(match_id,user_id,name,message) VALUES($1,$2,$3,$4) RETURNING *', [req.params.id, req.user.id, req.user.name, message]);
  io.to(req.params.id).emit('chat:new', saved.rows[0]);
  res.status(201).json(saved.rows[0]);
}));

app.post('/api/matches/:id/ask', asyncRoute(async (req, res) => {
  const question = String(req.body.question || '').trim();
  if (!question || question.length > 500) return res.status(400).json({ error: 'Enter a question up to 500 characters.' });
  const matchResult = await pool.query('SELECT * FROM matches WHERE id=$1', [req.params.id]);
  const match = matchResult.rows[0];
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const balls = await pool.query('SELECT seq,over_number,ball_number,runs,wicket,commentary FROM balls WHERE match_id=$1 ORDER BY seq DESC LIMIT 24', [req.params.id]);
  res.json({ answer: await askMatch(question, match, balls.rows) });
}));

async function simulateBall(matchId) {
  // Lock the match row so two simulator instances cannot allocate the same sequence.
  const client = await pool.connect();
  let savedBall, updatedMatch;
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT * FROM matches WHERE id=$1 FOR UPDATE', [matchId]);
    const match = found.rows[0];
    if (!match || match.status !== 'LIVE') { await client.query('ROLLBACK'); return; }
    const runs = [0, 0, 1, 1, 2, 3, 4, 4, 6][Math.floor(Math.random() * 9)];
    const wicket = Math.random() < 0.04;
    const seqResult = await client.query('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM balls WHERE match_id=$1', [matchId]);
    const seq = Number(seqResult.rows[0].seq);
    const legalBalls = match.legal_balls + 1;
    const overNumber = Math.floor(match.legal_balls / 6);
    const ballNumber = (match.legal_balls % 6) + 1;
    const insert = await client.query(`INSERT INTO balls(match_id,seq,over_number,ball_number,runs,wicket,commentary)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [matchId, seq, overNumber, ballNumber, runs, wicket, `${runs} run${runs === 1 ? '' : 's'}${wicket ? ' and a wicket' : ''}.`]);
    savedBall = insert.rows[0];
    const nextWickets = Math.min(10, match.wickets + (wicket ? 1 : 0));
    const nextStatus = legalBalls >= 120 || nextWickets >= 10 ? 'COMPLETED' : 'LIVE';
    const update = await client.query(`UPDATE matches SET runs=runs+$1,wickets=$2,legal_balls=$3,current_over=$4,status=$5 WHERE id=$6 RETURNING *`, [runs, nextWickets, legalBalls, Math.floor(legalBalls / 6), nextStatus, matchId]);
    updatedMatch = update.rows[0];
    // Settle predictions when six legal deliveries complete the over.
    if (legalBalls % 6 === 0) {
      const overRuns = await client.query('SELECT COALESCE(SUM(runs),0)::int AS total FROM balls WHERE match_id=$1 AND over_number=$2', [matchId, overNumber]);
      const total = overRuns.rows[0].total;
      const actualBucket = total <= 5 ? '0-5' : total <= 10 ? '6-10' : '11+';
      await client.query(`INSERT INTO prediction_scores(prediction_id,points)
        SELECT id, CASE WHEN bucket=$2 THEN 10 ELSE 0 END FROM predictions
        WHERE match_id=$1 AND over_number=$3 ON CONFLICT(prediction_id) DO NOTHING`, [matchId, actualBucket, overNumber]);
      // Closest bucket receives 3 points if no exact match.
      const bucketRank = { '0-5': 0, '6-10': 1, '11+': 2 };
      const predictions = await client.query('SELECT id,bucket FROM predictions WHERE match_id=$1 AND over_number=$2', [matchId, overNumber]);
      for (const p of predictions.rows) {
        if (p.bucket !== actualBucket && Math.abs(bucketRank[p.bucket] - bucketRank[actualBucket]) === 1)
          await client.query('UPDATE prediction_scores SET points=3 WHERE prediction_id=$1 AND points=0', [p.id]);
      }
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  // Commentary is generated after the score transaction, so AI latency never blocks live score updates.
  io.to(matchId).emit('match:update', { match: updatedMatch, ball: savedBall });
  commentary(savedBall, updatedMatch).then(async line => {
    await pool.query('UPDATE balls SET commentary=$1 WHERE id=$2', [line, savedBall.id]);
    io.to(matchId).emit('ball:commentary', { id: savedBall.id, commentary: line });
  }).catch(err => console.error('Commentary error:', err.message));
}

app.post('/api/matches/:id/simulate', auth, admin, asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT id,status FROM matches WHERE id=$1', [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: 'Match not found' });
  if (result.rows[0].status !== 'LIVE') return res.status(409).json({ error: 'Match is not live.' });
  if (!timers.has(req.params.id)) {
    const timer = setInterval(() => simulateBall(req.params.id).catch(err => console.error('Simulator error:', err.message)), 3000);
    timers.set(req.params.id, timer);
  }
  res.json({ ok: true, message: 'Simulator running: one ball every 3 seconds.' });
}));
app.post('/api/matches/:id/simulate/stop', auth, admin, (req, res) => {
  const timer = timers.get(req.params.id);
  if (timer) clearInterval(timer);
  timers.delete(req.params.id);
  res.json({ ok: true, message: 'Simulator stopped.' });
});

io.on('connection', socket => {
  socket.on('match:join', id => { if (typeof id === 'string' && id.length <= 80) socket.join(id); });
  socket.on('match:leave', id => { if (typeof id === 'string') socket.leave(id); });
});
app.use((err, req, res, next) => {
  console.error(err);
  if (err.code === '23505') return res.status(409).json({ error: 'This action already exists.' });
  res.status(500).json({ error: 'Internal server error.' });
});

const port = Number(process.env.PORT || 4000);
initDb().then(() => httpServer.listen(port, () => console.log(`Krikbuzz API running on port ${port}`)))
  .catch(error => { console.error('Database initialization failed:', error); process.exit(1); });
