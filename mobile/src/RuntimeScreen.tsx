import React, { useEffect, useRef, useState } from "react";
import { AppState, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { C } from "./theme";
import { ago, ArbiterStatus, DecisionEntry, fetchRuntime, LatencyStatus, Probe, RuntimeSnapshot } from "./runtimeStatus";

const POLL_MS = 2000;

/**
 * Remote → Runtime: live view of the PC runtime's status endpoints
 * (GET /arbiter, /decisions, /latency, /health). Polls every 2 s while this
 * screen is mounted AND the app is in the foreground; each section hides
 * itself behind a "not enabled" note when its endpoint answers 404.
 */
export function RuntimeScreen({ base }: { base: string }) {
  const [snap, setSnap] = useState<RuntimeSnapshot | null>(null);
  const [paused, setPaused] = useState(false);
  const [active, setActive] = useState(AppState.currentState === "active");
  const [loading, setLoading] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    const sub = AppState.addEventListener("change", (s) => setActive(s === "active"));
    return () => {
      alive.current = false;
      sub.remove();
    };
  }, []);

  const refresh = async () => {
    setLoading(true);
    const next = await fetchRuntime(base);
    if (alive.current) {
      setSnap(next);
      setLoading(false);
    }
  };

  useEffect(() => {
    if (paused || !active) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const loop = async () => {
      const next = await fetchRuntime(base);
      if (stopped) return;
      setSnap(next);
      timer = setTimeout(loop, POLL_MS);
    };
    loop();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [base, paused, active]);

  const offline =
    snap !== null &&
    snap.health.state === "error" &&
    [snap.arbiter, snap.decisions, snap.latency].every((p) => p.state === "error");
  const status = !snap
    ? "connecting…"
    : offline
      ? `offline (${(snap.health as { message: string }).message})`
      : paused
        ? "paused"
        : !active
          ? "idle (app in background)"
          : `live · every ${POLL_MS / 1000}s`;

  return (
    <ScrollView
      contentContainerStyle={{ padding: 12, gap: 12 }}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={refresh} tintColor={C.teal} colors={[C.teal]} />}
    >
      <View style={[s.row, { justifyContent: "space-between" }]}>
        <Text
          style={s.sub}
          accessibilityRole="text"
          accessibilityLiveRegion="polite"
          accessibilityLabel={`Runtime at ${base}, status ${status}`}
        >
          {base} · <Text style={{ color: offline ? C.danger : paused ? C.dim : C.teal }}>{status}</Text>
        </Text>
        <Pressable
          style={s.btnSmall}
          onPress={() => setPaused(!paused)}
          accessibilityRole="button"
          accessibilityLabel={paused ? "Resume polling the runtime" : "Pause polling the runtime"}
        >
          <Text style={s.btnText}>{paused ? "Resume" : "Pause"}</Text>
        </Pressable>
      </View>
      {offline && (
        <Text style={s.err} accessibilityRole="alert">
          Can't reach the runtime. Check that it runs with CIRCE_HOST=0.0.0.0 and that PC host:port in Settings is right.
        </Text>
      )}
      {snap && !offline && (
        <>
          <Section title="Speech arbiter" probe={snap.arbiter} offHint="Not enabled. Start the runtime with CIRCE_ARBITER=1 (or CIRCE_BARGE_IN=1).">
            {(a) => <Arbiter a={a} decisions={snap.decisions.state === "ok" ? snap.decisions.data : []} now={snap.at} />}
          </Section>
          <Section title="Latency" probe={snap.latency} offHint="This runtime does not expose /latency (older build).">
            {(l) => <Latency l={l} />}
          </Section>
          <Section title="Decisions" probe={snap.decisions} offHint="Decision log is disabled on this runtime.">
            {(d) => <Decisions d={d} now={snap.at} />}
          </Section>
        </>
      )}
    </ScrollView>
  );
}

function Section<T>({ title, probe, offHint, children }: { title: string; probe: Probe<T>; offHint: string; children: (data: T) => React.ReactNode }) {
  return (
    <View style={s.card} accessible={false}>
      <Text style={s.h2} accessibilityRole="header">
        {title}
      </Text>
      {probe.state === "ok" ? (
        children(probe.data)
      ) : probe.state === "off" ? (
        <Text style={s.hint} accessibilityLabel={`${title}: not enabled. ${offHint}`}>
          not enabled — {offHint}
        </Text>
      ) : (
        <Text style={s.err} accessibilityLabel={`${title}: error, ${probe.message}`}>
          error: {probe.message}
        </Text>
      )}
    </View>
  );
}

function Arbiter({ a, decisions, now }: { a: ArbiterStatus; decisions: DecisionEntry[]; now: number }) {
  const cur = a.current;
  const speaking = cur
    ? `${cur.source} (prio ${cur.priority})${cur.playingAt ? ` · playing ${ago(cur.playingAt, now).replace(" ago", "")}` : " · synthesizing"}`
    : "nobody";
  const recent = decisions.filter((d) => d.actor === "arbiter").slice(0, 5);
  return (
    <View style={{ gap: 4 }}>
      <Text style={s.label} accessibilityLabel={`Speaking now: ${speaking}`}>
        Speaking: <Text style={{ color: cur ? C.teal : C.dim }}>{speaking}</Text>
      </Text>
      {!!cur?.text && (
        <Text style={s.quote} numberOfLines={3}>
          “{cur.text}”
        </Text>
      )}
      <Text style={s.label} accessibilityLabel={`Queue: ${a.queued.length ? a.queued.map((q) => q.source).join(", ") : "empty"}`}>
        Queue: <Text style={{ color: C.purple }}>{a.queued.length ? a.queued.map((q) => `${q.source}(${q.priority})`).join(" → ") : "empty"}</Text>
      </Text>
      <View style={[s.row, { flexWrap: "wrap" }]}>
        <Stat label="granted" value={a.granted} />
        <Stat label="skipped" value={a.dropped} warn={a.dropped > 0} />
        <Stat label="interrupted" value={a.interrupted} warn={a.interrupted > 0} />
      </View>
      {recent.length > 0 && (
        <View style={{ marginTop: 4 }}>
          <Text style={s.hint}>Recent skips / interrupts</Text>
          {recent.map((d, i) => (
            <Text key={`${d.ts}-${i}`} style={s.feed} accessibilityLabel={`${ago(d.ts, now)}: ${d.action}, because ${d.reason}`}>
              <Text style={{ color: C.dim }}>{ago(d.ts, now)} </Text>
              {d.action} — <Text style={{ color: C.dim }}>{d.reason}</Text>
            </Text>
          ))}
        </View>
      )}
    </View>
  );
}

function Stat({ label, value, warn }: { label: string; value: number; warn?: boolean }) {
  return (
    <View style={s.stat} accessible accessibilityLabel={`${label}: ${value}`}>
      <Text style={[s.statValue, warn && { color: C.danger }]}>{value}</Text>
      <Text style={s.hint}>{label}</Text>
    </View>
  );
}

function Latency({ l }: { l: LatencyStatus }) {
  if (l.count === 0) return <Text style={s.hint}>no timed turns yet</Text>;
  const rows: [string, { p50: number; p95: number }][] = [
    ["total", l.total],
    ["chat → brain", l.chatToBrain],
    ["brain → 1st sentence", l.brainToFirstSentence],
    ["1st sentence → audio", l.firstSentenceToAudio],
  ];
  return (
    <View style={{ gap: 2 }}>
      {rows.map(([name, p]) => (
        <View key={name} style={[s.row, { justifyContent: "space-between" }]} accessible accessibilityLabel={`${name}: median ${p.p50} milliseconds, 95th percentile ${p.p95} milliseconds`}>
          <Text style={s.label}>{name}</Text>
          <Text style={[s.label, name === "total" && l.overBudget && { color: C.danger }]}>
            p50 {p.p50}ms · p95 {p.p95}ms
          </Text>
        </View>
      ))}
      <Text style={s.hint}>
        {l.count} turns · budget {l.budgetMs}ms{l.overBudget ? " · OVER BUDGET" : ""}
        {l.maxTokens !== null ? ` · max_tokens ${l.maxTokens}` : ""}
      </Text>
    </View>
  );
}

function Decisions({ d, now }: { d: DecisionEntry[]; now: number }) {
  if (!d.length) return <Text style={s.hint}>no unprompted actions yet</Text>;
  return (
    <View style={{ gap: 4 }}>
      {d.map((e, i) => (
        <View key={`${e.ts}-${i}`} accessible accessibilityLabel={`${ago(e.ts, now)}, ${e.actor} ${e.action}, because ${e.reason}`}>
          <Text style={s.feed}>
            <Text style={{ color: C.dim }}>{ago(e.ts, now)} </Text>
            <Text style={{ color: C.purple }}>[{e.actor}] </Text>
            {e.action}
          </Text>
          <Text style={[s.hint, { marginLeft: 8 }]}>{e.reason}</Text>
        </View>
      ))}
    </View>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  sub: { color: C.dim, fontSize: 12, flex: 1 },
  card: { padding: 12, backgroundColor: C.panel, borderRadius: 12, borderWidth: 1, borderColor: C.border },
  h2: { color: C.teal, fontSize: 16, fontWeight: "700", marginBottom: 6 },
  label: { color: C.text, fontSize: 13 },
  quote: { color: C.text, fontSize: 13, fontStyle: "italic", opacity: 0.85 },
  hint: { color: C.dim, fontSize: 12 },
  err: { color: C.danger, fontSize: 13 },
  feed: { color: C.text, fontSize: 13 },
  stat: { backgroundColor: C.panel2, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, alignItems: "center", minWidth: 80 },
  statValue: { color: C.text, fontSize: 18, fontWeight: "700" },
  btnSmall: { backgroundColor: C.teal, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 6 },
  btnText: { color: C.bg, fontWeight: "700" },
});
