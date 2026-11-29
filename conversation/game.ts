// A seat's projection as `truco_match_seat` publishes it, and the controls drawn over it.
export type Target = { id: string; label: string; event: string; payload: Record<string, unknown> };
export type View = {
  phase: string; hand: number[]; available: number[]; actions: string[];
  turn: string; seat: string; stake: number; offer: number; hand_no: number; goal: number; variant: string;
  score_a: number; score_b: number; games_a: number; games_b: number;
  result: string; winner: string; opponent_count: number;
  tricks: string[];
  plays: {seat: string; card: number; covered: boolean; trick: number}[];
  log: {seat: string; kind: string; count: number}[];
};
export const cardName = (card: number) => card < 0 ? "Carta oculta" :
  `${["4", "5", "6", "7", "Q", "J", "K", "A", "2", "3"][Math.floor(card / 4)]}${["♦", "♠", "♥", "♣"][card % 4]}`;

export function targetAllowed(target: Target, view: View): boolean {
  return view.actions.includes(target.event) && (target.event !== "play" || view.available.includes(Number(target.payload.slot)));
}

export const isCoveredPlay = (target: Target) => target.event === "play" && target.payload.covered === true;
