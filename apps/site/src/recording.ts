// The inline desktop recording and the full desktop demo use the same timed requests.
// A fetch starts in Network. Console shows when the chart used the response.
export const duration = 6;
export const teaserEnd = 4.05;
export const lanes = ["Voice", "Clicks", "Network", "Console"] as const;

export const requests = [
  { range: "7d", start: 1020, duration: 2400, total: "$8,412" },
  { range: "1h", start: 1720, duration: 200, total: "$48" },
] as const;
const [week, hour] = requests;

interface Moment {
  at: number;
  end?: number;
  lane: (typeof lanes)[number];
  kind: "Voice" | "Click" | "Log" | "Fetch";
  text: string;
  status?: number;
  stale?: boolean;
}

function request({ start, range, duration }: (typeof requests)[number]): Moment {
  return {
    at: start / 1000,
    end: (start + duration) / 1000,
    lane: "Network",
    kind: "Fetch",
    text: `GET /spend?range=${range}`,
    status: 200,
  };
}

function rendered({ start, duration, range, total }: (typeof requests)[number]): Moment {
  return {
    at: (start + duration) / 1000,
    lane: "Console",
    kind: "Log",
    text: `Rendered ${range} · ${total}`,
    stale: range === week.range,
  };
}

export const moments: Moment[] = [
  { at: 0.15, end: 1.78, lane: "Voice", kind: "Voice", text: "“Seven days, then one hour.”" },
  { at: 1, lane: "Clicks", kind: "Click", text: week.range },
  request(week),
  { at: 1.7, lane: "Clicks", kind: "Click", text: hour.range },
  request(hour),
  rendered(hour),
  rendered(week),
  { at: 4.11, end: 5.6, lane: "Voice", kind: "Voice", text: "“Why did it jump to eight grand?”" },
];
