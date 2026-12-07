// Gambling communities, by name. Reddit puts its 18+ gate on these (r/slots,
// r/onlinegambling…), which marks every post in them NSFW. Since 2026-12-07
// (operator's call) autopilot may comment on 18+ posts in these communities
// only; an 18+ post anywhere else is still skipped.

const GAMBLING = /gambl|casino|slots?\b|^slot|sportsbook|sportsbet|betting|^bets?\b|bets$|poker|blackjack|roulette|baccarat|lotter|lotto|bingo|^stake|wager|parlay|bookie|draftkings|fanduel|igaming/i;

export function isGamblingCommunity(subreddit: string): boolean {
  const name = String(subreddit ?? '').trim().replace(/^\/?r\//i, '');
  return !!name && GAMBLING.test(name);
}
