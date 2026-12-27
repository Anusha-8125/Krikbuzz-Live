import { GoogleGenerativeAI } from '@google/generative-ai';

let model;
if (process.env.GEMINI_API_KEY) {
  const client = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  model = client.getGenerativeModel({ model: process.env.GEMINI_MODEL || 'gemini-2.0-flash' });
}

export async function commentary(ball, match) {
  const fallback = `${ball.runs} run${ball.runs === 1 ? '' : 's'}${ball.wicket ? ' and a wicket' : ''} from the delivery.`;
  if (!model) return fallback;
  try {
    const prompt = `Write one short cricket commentary sentence using only these facts. Teams: ${match.team_a} vs ${match.team_b}. Runs from this ball: ${ball.runs}. Wicket: ${ball.wicket}. Do not invent player names, bowler names or events.`;
    const result = await model.generateContent(prompt);
    return result.response.text().trim().slice(0, 240) || fallback;
  } catch (error) { console.error('Gemini commentary failed:', error.message); return fallback; }
}

export async function askMatch(question, match, balls) {
  const context = {
    match: { title: match.title, teamA: match.team_a, teamB: match.team_b, runs: match.runs, wickets: match.wickets, legalBalls: match.legal_balls, status: match.status },
    recentBalls: [...balls].reverse()
  };
  if (!model) return `Current database score: ${match.team_a} ${match.runs}/${match.wickets} after ${Math.floor(match.legal_balls / 6)}.${match.legal_balls % 6} overs. Configure GEMINI_API_KEY to enable natural-language answers.`;
  try {
    const result = await model.generateContent(`You are a cricket match assistant. Answer strictly from the JSON database context below. Never invent facts. If the requested fact is missing, say: "I don't have that information in the match data." Keep the answer concise.\nDATABASE CONTEXT: ${JSON.stringify(context)}\nQUESTION: ${question}`);
    return result.response.text().trim().slice(0, 1200);
  } catch (error) { console.error('Gemini Ask the Match failed:', error.message); return 'AI is temporarily unavailable. Please try again.'; }
}
