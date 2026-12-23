// Placeholder session titles (G27): uncurated mountain + weather, duplicates allowed.
const MOUNTAINS = ["k2", "everest", "denali", "kilimanjaro", "mont-blanc", "aconcagua", "elbrus", "rainier"];
const WEATHER = ["snowy", "sunny", "stormy", "foggy", "windy", "clear", "frosty", "dusty"];

export function placeholderTitle(random: () => number = Math.random): string {
  const pick = <T,>(arr: T[]) => arr[Math.floor(random() * arr.length)];
  return `${pick(WEATHER)}-${pick(MOUNTAINS)}`;
}
