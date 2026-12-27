// Faixas de nível sobre o XP total acumulado: 0–100, 100–500, 500–1000 e +500 por nível.
export function getXpProgress(totalXp) {
  const xp = Number.isFinite(Number(totalXp)) ? Math.max(0, Math.trunc(Number(totalXp))) : 0;
  let level = 1;
  let start = 0;
  let goal = 100;
  if (xp >= 500) {
    level = Math.floor(xp / 500) + 2;
    start = (level - 2) * 500;
    goal = start + 500;
  } else if (xp >= 100) {
    level = 2;
    start = 100;
    goal = 500;
  }
  const percent = Math.floor(((xp - start) / (goal - start)) * 100);
  const filled = Math.floor(percent / 10);
  return {
    level,
    xp,
    goal,
    percent,
    label: `${xp}/${goal}`,
    bar: '█'.repeat(filled) + '░'.repeat(10 - filled),
  };
}
