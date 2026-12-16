import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { refreshLeaderboardSnapshot } from "./refresh-snapshot.mjs";
import { buildLeaderboardVersionManifest } from "./snapshot-builder.mjs";

const deckA = "legacy-card-a1,card-a2";
const hashFallbackCard = "da2ee086e9a0f6810ad65262a7358ccb";
const deckB = `card-b1,card-b2,${hashFallbackCard}`;
const battleCardA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const battleCardB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const battleCardC = "cccccccccccccccccccccccccccccccc";
const battleCardD = "dddddddddddddddddddddddddddddddd";
const battleDeckA = `${battleCardA},${battleCardB}`;
const battleDeckB = `${battleCardC},${battleCardD}`;
const battleCampKey = "\u6240\u5c5e\u9663\u55b6";
const sameNameBaseCard = "1a77c61bcc768b64be1acad848186a64";
const sameNameReskinCard = "8672f243febe9423fdfd9faf7c58ae1d";
const sameNameDistinctCard = "47ed07df5d2c441760a1451172fa3768";
const sameNameConflictingReskinCard = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

async function writeJson(path, payload) {
  await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

async function writeJsonl(path, rows) {
  await writeFile(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
}

function execFileAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function card(cardId, cardCode, name, extra = {}) {
  return {
    ...(cardId === "card-b2" ? { faction: "unknown" } : {}),
    ...extra,
    card_hash: cardId,
    card_code: cardCode,
    force: "",
    intelligence: "",
    image_url: `https://image.example.test/${cardId}.jpg`,
    label: extra.label ?? `${name}(1.0 槍兵)`
  };
}

function officialGeneralRow(cardId, name, serial, skillIndexes = [], overrides = {}) {
  const skills = Array.isArray(skillIndexes) ? skillIndexes : String(skillIndexes || "").split(":").filter(Boolean);
  const fields = [
    cardId,
    `ds-${cardId}`,
    `face-${cardId}`,
    name,
    name,
    "0",
    "0",
    "1",
    "1",
    "0",
    "0",
    "0",
    String(serial),
    "0",
    "0",
    "-1",
    "0",
    "6",
    "3",
    skills[0] ?? "-1",
    skills[1] ?? "-1",
    skills[2] ?? "-1",
    "0",
    "0",
    "0",
    "0:4"
  ];
  if (cardId === "card-b2") Object.assign(fields, { 8: "PL", 12: "116" });
  Object.assign(fields, overrides);
  return fields.join(",");
}

function unknownFactionCount(payload) {
  return (JSON.stringify(payload).match(/"faction":"unknown"/g) || []).length;
}

function deckRow(id, deckId, cards, rank, winCount, lossCount, runId = 1) {
  const sampleCount = winCount + lossCount;
  return {
    id,
    run_id: runId,
    row_type: "deck",
    rank_scope: "all",
    cluster_enabled: 0,
    rank,
    sample_count: sampleCount,
    wilson_lower_bound: winCount > lossCount ? 0.9 : 0.1,
    row_json: {
      deck_fingerprint: deckId,
      deck_name: cards.map((item) => item.label).join(" / "),
      sample_count: sampleCount,
      win_count: winCount,
      loss_count: lossCount,
      draw_count: 0,
      win_rate: sampleCount ? winCount / sampleCount : null,
      cards,
      behavior_stats: {
        weapons: [{ name: "孫子", sample_count: sampleCount, usage_rate: 1, low_sample: true }],
        styles: [{ name: "士気", sample_count: sampleCount, usage_rate: 1, low_sample: true }],
        souls: []
      }
    }
  };
}

function archetypeRow(id, title, cards, rank, winCount, lossCount, representativeDeckId = deckB, memberDecks = [], runId = 1) {
  const sampleCount = winCount + lossCount;
  return {
    id,
    run_id: runId,
    row_type: "archetype",
    rank_scope: "all",
    cluster_enabled: 1,
    rank,
    sample_count: sampleCount,
    row_json: {
      archetype_id: `cluster-${id}`,
      title,
      sample_count: sampleCount,
      win_count: winCount,
      loss_count: lossCount,
      draw_count: 0,
      win_rate: sampleCount ? winCount / sampleCount : null,
      core_cards: cards.slice(0, 1),
      representative_deck: {
        deck_fingerprint: representativeDeckId,
        deck_name: cards.map((item) => item.label).join(" / "),
        cards
      },
      member_decks: memberDecks,
      behavior_stats: {
        weapons: [{ name: "瀛瓙", sample_count: sampleCount, usage_rate: 1, low_sample: true }],
        styles: [{ name: "澹皸", sample_count: sampleCount, usage_rate: 1, low_sample: true }],
        souls: []
      }
    }
  };
}

function matchSide(id, matchId, sideIndex, result, playerName, profile = {}, overrides = {}) {
  return {
    id,
    match_id: matchId,
    side_index: sideIndex,
    role: overrides.role || "player",
    player_name: playerName,
    follow_id: "followId" in overrides ? overrides.followId : String(id),
    result,
    profile_json: {
      ...profile,
      battle_stats: {
        strategy_count: {
          by_slot: [3, 1]
        }
      }
    },
    selected_json: {
      school: {
        name: "士気",
        summary: "壱之型：発動 弐之型：発動 参之型：発動"
      }
    }
  };
}

function deckUnitRows(startId, deckId, deckFingerprint) {
  return String(deckFingerprint || "")
    .split(",")
    .filter(Boolean)
    .map((cardHash, index) => ({
      id: startId + index,
      deck_id: deckId,
      slot: index + 1,
      card_hash: cardHash
    }));
}

async function createLegacyFixture(root, options = {}) {
  const tableRoot = join(root, "tables");
  const cardRoot = join(root, "cards");
  const includeBattleFestival = Boolean(options.includeBattleFestival);
  const includeBattleFestivalMatches = Boolean(options.includeBattleFestivalMatches);
  const includeOldVersion = Boolean(options.includeOldVersion);
  const includeBattleFestivalCamp = options.includeBattleFestivalCamp !== false;
  const includeBattleFestivalMeritSamples = Boolean(options.includeBattleFestivalMeritSamples);
  const includeBattleFestivalOpenPeriodStartMatch = Boolean(options.includeBattleFestivalOpenPeriodStartMatch);
  const includeSameNameCardClusters = Boolean(options.includeSameNameCardClusters);
  const battleFestivalUploadScope = options.battleFestivalUploadScope || null;
  const battleFestivalUploadScopes = options.battleFestivalUploadScopes || (battleFestivalUploadScope ? [battleFestivalUploadScope] : []);
  await mkdir(tableRoot, { recursive: true });
  await mkdir(cardRoot, { recursive: true });
  await writeJsonl(join(tableRoot, "server_share_config.jsonl"), [
    { id: 1, target_version: "Ver.test", updated_at: "2026-05-25T00:00:00" }
  ]);
  if (battleFestivalUploadScopes.length) {
    await writeJsonl(join(tableRoot, "server_uploads.jsonl"), battleFestivalUploadScopes.map((scope, index) => ({
      id: 10 + index,
      status: "completed",
      package_id: `pkg-battle-festival-${index}`,
      target_version: "Ver.test",
      date_from: "2026-06-11",
      date_to: "2026-06-12",
      imported_match_count: 0,
      ...scope.upload
    })));
    await writeJsonl(join(tableRoot, "shared_contribution_packages.jsonl"), battleFestivalUploadScopes.map((scope, index) => ({
      id: 20 + index,
      package_id: `pkg-battle-festival-${index}`,
      target_version: "Ver.test",
      mode_scope: "battle_festival",
      festival_date_from: "2026-06-11",
      festival_date_to: "2026-06-13",
      festival_period_source: "official",
      ...scope.package
    })));
  }
  const runs = [
    {
      id: 1,
      status: "ready",
      target_version: "Ver.test",
      date_from: "2026-05-20",
      date_to: "2026-05-25",
      include_solo: 0,
      include_battle_festival: 0,
      generated_at: "2026-05-25T00:00:00",
      updated_at: "2026-05-25T00:00:00"
    }
  ];
  if (includeBattleFestival) {
    runs.push({
      id: 2,
      status: "ready",
      target_version: "Ver.test",
      date_from: "2026-06-10",
      date_to: "2026-06-14",
      include_solo: 0,
      include_battle_festival: 1,
      generated_at: "2026-06-12T00:00:00",
      updated_at: "2026-06-12T00:00:00"
    });
  }
  if (includeOldVersion) {
    runs.push({
      id: 3,
      status: "ready",
      target_version: "Ver.old",
      date_from: "2026-05-01",
      date_to: "2026-05-10",
      include_solo: 0,
      include_battle_festival: 0,
      generated_at: "2026-05-10T00:00:00",
      updated_at: "2026-05-10T00:00:00"
    });
  }
  await writeJsonl(join(tableRoot, "server_leaderboard_runs.jsonl"), runs);
  const rows = [
    deckRow(1, deckA, [card("legacy-card-a1", "蒼001", "Alpha"), card("card-a2", "蒼002", "Beta")], 1, 0, 1),
    deckRow(2, deckB, [
      card("card-b1", "緋001", "Gamma"),
      card("card-b2", "緋002", "Delta", { label: "未识别卡(card-b2)" }),
      card(hashFallbackCard, "", "Official Hash", { faction: "unknown", label: `${hashFallbackCard.slice(0, 8)}(1.0 槍兵)` })
    ], 2, 1, 0),
    archetypeRow(3, "Published Cluster", [
      card("card-b1", "緋001", "Gamma"),
      card("card-b2", "緋002", "Delta"),
      card(hashFallbackCard, "", "Official Hash", { faction: "unknown", label: "Unknown Card(da2ee086)" })
    ], 1, 4, 1, deckB, [
      { deck_fingerprint: deckA, sample_count: 2 },
      { deck_fingerprint: deckB, sample_count: 3 }
    ]),
    archetypeRow(4, "Published Cluster", [card("card-b1", "緋001", "Gamma"), card("card-a2", "蒼002", "Beta")], 2, 1, 0, deckB, [
      { deck_fingerprint: deckB, sample_count: 1 }
    ]),
    archetypeRow(5, "Late Better Cluster", [card("legacy-card-a1", "蒼001", "Alpha"), card("card-a2", "蒼002", "Beta")], 99, 10, 0, deckA, [
      { deck_fingerprint: deckA, sample_count: 10 }
    ])
  ];
  if (includeSameNameCardClusters) {
    rows.push(
      deckRow(20, sameNameBaseCard, [card(sameNameBaseCard, "紫084", "足利尊氏")], 3, 4, 1),
      deckRow(21, sameNameReskinCard, [card(sameNameReskinCard, "EX197", "足利尊氏")], 4, 2, 1),
      deckRow(22, sameNameDistinctCard, [card(sameNameDistinctCard, "PL108", "足利尊氏")], 5, 1, 3),
      archetypeRow(23, "足利尊氏", [card(sameNameBaseCard, "紫084", "足利尊氏")], 3, 3, 1, sameNameBaseCard),
      archetypeRow(24, "足利尊氏", [card(sameNameReskinCard, "EX197", "足利尊氏")], 4, 2, 1, sameNameReskinCard),
      archetypeRow(25, "足利尊氏", [card(sameNameDistinctCard, "PL108", "足利尊氏")], 5, 1, 2, sameNameDistinctCard)
    );
  }
  if (includeBattleFestival) {
    rows.push(deckRow(6, deckA, [card("legacy-card-a1", "蒼001", "Alpha"), card("card-a2", "蒼002", "Beta")], 1, 3, 1, 2));
  }
  if (includeOldVersion) {
    rows.push(
      deckRow(7, deckA, [card("legacy-card-a1", "蒼001", "Alpha"), card("card-a2", "蒼002", "Beta")], 1, 2, 1, 3),
      archetypeRow(8, "Old Cluster", [card("legacy-card-a1", "蒼001", "Alpha"), card("card-a2", "蒼002", "Beta")], 1, 2, 1, deckA, [
        { deck_fingerprint: deckA, sample_count: 3 }
      ], 3)
    );
  }
  await writeJsonl(join(tableRoot, "server_leaderboard_rows.jsonl"), rows);
  const matches = [
    {
      id: 1,
      version: "Ver.test",
      played_at: "2026-05-21 12:00",
      created_at: "2026-05-21 12:00",
      play_url: "https://eiketsu.example.test/play/1",
      detail_url: "https://eiketsu.example.test/detail/1",
      replay_id: "fixture-replay-1"
    }
  ];
  if (includeSameNameCardClusters) {
    matches.push(
      {
        id: 20,
        version: "Ver.test",
        played_at: "2026-05-22 12:00",
        created_at: "2026-05-22 12:00",
        play_url: "https://eiketsu.example.test/play/same-name-base",
        detail_url: "https://eiketsu.example.test/detail/same-name-base",
        replay_id: "same-name-base"
      },
      {
        id: 21,
        version: "Ver.test",
        played_at: "2026-05-23 12:00",
        created_at: "2026-05-23 12:00",
        play_url: "https://eiketsu.example.test/play/same-name-reskin",
        detail_url: "https://eiketsu.example.test/detail/same-name-reskin",
        replay_id: "same-name-reskin"
      },
      {
        id: 22,
        version: "Ver.test",
        played_at: "2026-05-24 12:00",
        created_at: "2026-05-24 12:00",
        play_url: "https://eiketsu.example.test/play/same-name-distinct",
        detail_url: "https://eiketsu.example.test/detail/same-name-distinct",
        replay_id: "same-name-distinct"
      }
    );
  }
  if (includeBattleFestivalMatches) {
    matches.push({
      id: 2,
      version: "Ver.test",
      mode: "戦祭り",
      played_at: "2026-05-24 18:00",
      created_at: "2026-05-24 18:00",
      play_url: "https://eiketsu.example.test/play/battle-festival",
      detail_url: "https://eiketsu.example.test/detail/battle-festival",
      replay_id: "battle-festival-replay"
    });
    if (includeBattleFestivalOpenPeriodStartMatch) {
      matches.push({
        id: 9,
        version: "Ver.test",
        mode: matches[matches.length - 1].mode,
        played_at: "2026-05-22 13:00",
        created_at: "2026-05-22 13:00",
        play_url: "https://eiketsu.example.test/play/battle-festival-period-start",
        detail_url: "https://eiketsu.example.test/detail/battle-festival-period-start",
        replay_id: "battle-festival-replay-period-start"
      });
    }
    if (includeBattleFestivalMeritSamples) {
      matches.push(
        {
          id: 3,
          version: "Ver.test",
          mode: "戦祭り",
          played_at: "2026-05-24 19:00",
          created_at: "2026-05-24 19:00",
          play_url: "https://eiketsu.example.test/play/battle-festival-3",
          detail_url: "https://eiketsu.example.test/detail/battle-festival-3",
          replay_id: "battle-festival-replay-3"
        },
        {
          id: 4,
          version: "Ver.test",
          mode: "戦祭り",
          played_at: "2026-05-24 22:00",
          created_at: "2026-05-24 22:00",
          play_url: "https://eiketsu.example.test/play/battle-festival-4",
          detail_url: "https://eiketsu.example.test/detail/battle-festival-4",
          replay_id: "battle-festival-replay-4"
        },
        {
          id: 5,
          version: "Ver.test",
          mode: "戦祭り",
          played_at: "2026-05-24 23:00",
          created_at: "2026-05-24 23:00",
          play_url: "https://eiketsu.example.test/play/battle-festival-5",
          detail_url: "https://eiketsu.example.test/detail/battle-festival-5",
          replay_id: "battle-festival-replay-5"
        },
        {
          id: 6,
          version: "Ver.test",
          mode: "戦祭り",
          played_at: "2026-05-25 01:00",
          created_at: "2026-05-25 01:00",
          play_url: "https://eiketsu.example.test/play/battle-festival-6",
          detail_url: "https://eiketsu.example.test/detail/battle-festival-6",
          replay_id: "battle-festival-replay-6"
        },
        {
          id: 7,
          version: "Ver.test",
          mode: "戦祭り",
          played_at: "2026-05-25 02:00",
          created_at: "2026-05-25 02:00",
          play_url: "https://eiketsu.example.test/play/battle-festival-7",
          detail_url: "https://eiketsu.example.test/detail/battle-festival-7",
          replay_id: "battle-festival-replay-7"
        },
        {
          id: 8,
          version: "Ver.test",
          mode: "戦祭り",
          played_at: "2026-05-25 02:12",
          created_at: "2026-05-25 02:12",
          play_url: "https://eiketsu.example.test/play/battle-festival-8",
          detail_url: "https://eiketsu.example.test/detail/battle-festival-8",
          replay_id: "battle-festival-replay-8"
        }
      );
    }
  }
  await writeJsonl(join(tableRoot, "matches.jsonl"), matches);
  const matchDecks = [
    { id: 1, match_id: 1, side_index: 0, deck_fingerprint: deckA },
    { id: 2, match_id: 1, side_index: 1, deck_fingerprint: deckB }
  ];
  if (includeSameNameCardClusters) {
    matchDecks.push(
      { id: 100, match_id: 20, side_index: 0, deck_fingerprint: sameNameBaseCard },
      { id: 101, match_id: 20, side_index: 1, deck_fingerprint: deckA },
      { id: 102, match_id: 21, side_index: 0, deck_fingerprint: sameNameReskinCard },
      { id: 103, match_id: 21, side_index: 1, deck_fingerprint: deckA },
      { id: 104, match_id: 22, side_index: 0, deck_fingerprint: sameNameDistinctCard },
      { id: 105, match_id: 22, side_index: 1, deck_fingerprint: deckA }
    );
  }
  if (includeBattleFestivalMatches) {
    matchDecks.push(
      { id: 3, match_id: 2, side_index: 0, deck_fingerprint: battleDeckA },
      { id: 4, match_id: 2, side_index: 1, deck_fingerprint: battleDeckB }
    );
    if (includeBattleFestivalOpenPeriodStartMatch) {
      matchDecks.push(
        { id: 50, match_id: 9, side_index: 0, deck_fingerprint: battleDeckA },
        { id: 51, match_id: 9, side_index: 1, deck_fingerprint: battleDeckB }
      );
    }
    if (includeBattleFestivalMeritSamples) {
      matchDecks.push(
        { id: 5, match_id: 3, side_index: 0, deck_fingerprint: battleDeckA },
        { id: 6, match_id: 3, side_index: 1, deck_fingerprint: battleDeckB },
        { id: 7, match_id: 4, side_index: 0, deck_fingerprint: battleDeckA },
        { id: 8, match_id: 4, side_index: 1, deck_fingerprint: battleDeckB },
        { id: 9, match_id: 5, side_index: 0, deck_fingerprint: battleDeckA },
        { id: 10, match_id: 5, side_index: 1, deck_fingerprint: battleDeckB },
        { id: 11, match_id: 6, side_index: 0, deck_fingerprint: battleDeckA },
        { id: 12, match_id: 6, side_index: 1, deck_fingerprint: battleDeckA },
        { id: 13, match_id: 7, side_index: 0, deck_fingerprint: battleDeckA },
        { id: 14, match_id: 7, side_index: 1, deck_fingerprint: battleDeckB },
        { id: 15, match_id: 8, side_index: 0, deck_fingerprint: battleDeckA },
        { id: 16, match_id: 8, side_index: 1, deck_fingerprint: battleDeckB }
      );
    }
  }
  await writeJsonl(join(tableRoot, "match_decks.jsonl"), matchDecks);
  const matchSides = [
    matchSide(1, 1, 0, "loss", "alice"),
    matchSide(2, 1, 1, "win", "bob")
  ];
  if (includeSameNameCardClusters) {
    matchSides.push(
      matchSide(100, 20, 0, "win", "same-name-base"),
      matchSide(101, 20, 1, "loss", "base-opponent"),
      matchSide(102, 21, 0, "win", "same-name-reskin"),
      matchSide(103, 21, 1, "loss", "reskin-opponent"),
      matchSide(104, 22, 0, "loss", "same-name-distinct"),
      matchSide(105, 22, 1, "win", "distinct-opponent")
    );
  }
  if (includeBattleFestivalMatches) {
    const campProfiles = includeBattleFestivalCamp
      ? [{ [battleCampKey]: "\u6bb7\u8ecd" }, { [battleCampKey]: "\u5468\u8ecd" }]
      : [{}, {}];
    matchSides.push(
      matchSide(3, 2, 0, "win", "carol", campProfiles[0]),
      matchSide(4, 2, 1, "loss", "dave", campProfiles[1])
    );
    if (includeBattleFestivalOpenPeriodStartMatch) {
      matchSides.push(
        matchSide(50, 9, 0, "win", "period-start-rank", { ...campProfiles[0], "\u6226\u529f": "307822" }),
        matchSide(51, 9, 1, "loss", "period-start-opponent", campProfiles[1])
      );
    }
    if (includeBattleFestivalMeritSamples) {
      const yinCamp = includeBattleFestivalCamp ? { [battleCampKey]: "\u6bb7\u8ecd" } : {};
      const zhouCamp = includeBattleFestivalCamp ? { [battleCampKey]: "\u5468\u8ecd" } : {};
      matchSides.push(
        matchSide(5, 3, 0, "win", "odds-only", { ...yinCamp, "\u6226\u529f\u30aa\u30c3\u30ba": "\u00d79.9" }),
        matchSide(6, 3, 1, "unknown", "\u5929\u304b\u3089\u304a\u5869", { ...zhouCamp, "\u6226\u529f": "2100" }, { role: "enemy", followId: "" }),
        matchSide(7, 4, 0, "loss", "odds-only-2", { ...yinCamp, "\u6226\u529f\u30aa\u30c3\u30ba": "\u00d71.3" }),
        matchSide(8, 4, 1, "unknown", "\u5929\u304b\u3089\u304a\u5869", { ...zhouCamp, "\u6226\u529f": "124194" }, { role: "enemy", followId: "" }),
        matchSide(9, 5, 0, "win", "single-probe", yinCamp),
        matchSide(10, 5, 1, "unknown", "\u5358\u767a\u738b", { ...zhouCamp, "\u6226\u529f": "999999" }, { role: "enemy", followId: "" }),
        matchSide(11, 6, 0, "loss", "odds-only-3", yinCamp),
        matchSide(12, 6, 1, "unknown", "\u5929\u304b\u3089\u304a\u5869", { ...zhouCamp, "\u6226\u529f": "45000" }, { role: "enemy", followId: "" }),
        matchSide(13, 7, 0, "loss", "runner-opponent-1", yinCamp),
        matchSide(14, 7, 1, "unknown", "\u6700\u65b0\u65e5\u30e9\u30f3\u30ca\u30fc", { ...zhouCamp, "\u6226\u529f": "1000" }, { role: "enemy", followId: "" }),
        matchSide(15, 8, 0, "loss", "runner-opponent-2", yinCamp),
        matchSide(16, 8, 1, "unknown", "\u6700\u65b0\u65e5\u30e9\u30f3\u30ca\u30fc", { ...zhouCamp, "\u6226\u529f": "7000" }, { role: "enemy", followId: "" })
      );
    }
  }
  await writeJsonl(join(tableRoot, "match_sides.jsonl"), matchSides);
  const matchDeckUnits = [
    { id: 1, deck_id: 1, slot: 1, card_hash: "card-a1" },
    { id: 2, deck_id: 1, slot: 2, card_hash: "card-a2" },
    { id: 3, deck_id: 2, slot: 1, card_hash: "card-b1" },
    { id: 4, deck_id: 2, slot: 2, card_hash: "card-b2" }
  ];
  if (includeSameNameCardClusters) {
    matchDeckUnits.push(
      ...deckUnitRows(100, 100, sameNameBaseCard),
      ...deckUnitRows(110, 101, deckA),
      ...deckUnitRows(120, 102, sameNameReskinCard),
      ...deckUnitRows(130, 103, deckA),
      ...deckUnitRows(140, 104, sameNameDistinctCard),
      ...deckUnitRows(150, 105, deckA)
    );
  }
  if (includeBattleFestivalMatches) {
    matchDeckUnits.push(
      ...deckUnitRows(5, 3, battleDeckA),
      ...deckUnitRows(7, 4, battleDeckB)
    );
    if (includeBattleFestivalOpenPeriodStartMatch) {
      matchDeckUnits.push(
        ...deckUnitRows(50, 50, battleDeckA),
        ...deckUnitRows(52, 51, battleDeckB)
      );
    }
    if (includeBattleFestivalMeritSamples) {
      matchDeckUnits.push(
        ...deckUnitRows(9, 5, battleDeckA),
        ...deckUnitRows(11, 6, battleDeckB),
        ...deckUnitRows(13, 7, battleDeckA),
        ...deckUnitRows(15, 8, battleDeckB),
        ...deckUnitRows(17, 9, battleDeckA),
        ...deckUnitRows(19, 10, battleDeckB),
        ...deckUnitRows(21, 11, battleDeckA),
        ...deckUnitRows(23, 12, battleDeckA)
      );
    }
  }
  await writeJsonl(join(tableRoot, "match_deck_units.jsonl"), matchDeckUnits);
  await writeJson(join(cardRoot, "card_catalog.json"), {
    cards: [
      { hash_id: battleCardA, card_code: "BA001", name: "Battle Alpha", faction: "\u84bc", cost: "1.0", unitType: "\u69cd\u5175" },
      { hash_id: battleCardB, card_code: "BA002", name: "Battle Beta", faction: "\u84bc", cost: "1.0", unitType: "\u69cd\u5175" },
      { hash_id: battleCardC, card_code: "BB001", name: "Battle Gamma", faction: "\u7dcb", cost: "1.0", unitType: "\u5f13\u5175" },
      { hash_id: battleCardD, card_code: "BB002", name: "Battle Delta", faction: "\u7dcb", cost: "1.0", unitType: "\u5f13\u5175" },
      { hash_id: "card-a1", card_code: "蒼001", name: "Alpha", faction: "蒼", cost: "1.0", unitType: "妲嶅叺" },
      { hash_id: "card-a2", card_code: "蒼002", name: "Beta", faction: "蒼", cost: "1.0", unitType: "妲嶅叺" },
      { hash_id: "card-b1", card_code: "緋001", name: "Gamma", faction: "緋", cost: "1.0", unitType: "妲嶅叺" },
      { hash_id: "card-b2", card_code: "緋002", name: "Delta", faction: "緋", cost: "1.0", unitType: "妲嶅叺" },
      ...(includeSameNameCardClusters ? [
        {
          hash_id: sameNameBaseCard,
          card_code: "紫084",
          name: "足利尊氏",
          faction: "紫",
          cost: "3.5",
          unitType: "騎兵",
          gameplay_hash: "ashikaga-084"
        },
        {
          hash_id: sameNameReskinCard,
          card_code: "EX197",
          name: "足利尊氏",
          faction: "紫",
          cost: "3.5",
          unitType: "騎兵",
          gameplay_hash: "ashikaga-084"
        },
        {
          hash_id: sameNameDistinctCard,
          card_code: "PL108",
          name: "足利尊氏",
          faction: "紫",
          cost: "3.5",
          unitType: "剣豪",
          gameplay_hash: "ashikaga-084",
          variant_base_card_code: null,
          variant_kind: null
        },
        {
          hash_id: sameNameConflictingReskinCard,
          card_code: "EX998",
          name: "足利尊氏",
          faction: "紫",
          cost: "3.5",
          unitType: "騎兵",
          gameplay_hash: "ashikaga-084",
          variant_base_card_code: "PL108",
          variant_kind: "reskin"
        }
      ] : [])
    ]
  });
  await writeJson(join(cardRoot, "card_catalog_overlay.json"), { cards: [] });
  await writeJson(join(cardRoot, "datalist_api_base.json"), {
    color: ["color-a,蒼,30,60,160", "color-b,紫,140,0,120"],
    period: ["period-a,戦国"],
    cost: ["cost-a,1.0,10", "cost-b,3.5,35"],
    skill: ["skill-a,伏兵,伏,hidden,0", "skill-b,気合,気,grit,0"],
    unitType: ["unit-a,槍兵"],
    cardType: [
      "card-type-normal,通常,通常",
      "card-type-ex,EX,EX",
      "card-type-pl,PL,PL",
      "card-type-starter,スターター,ST"
    ],
    general: [
      officialGeneralRow("card-a1", "Alpha", 1, "0:1"),
      officialGeneralRow("card-a2", "Beta", 2),
      officialGeneralRow("card-b1", "Gamma", 3),
      officialGeneralRow("card-b2", "Delta", 4),
      officialGeneralRow(hashFallbackCard, "Official Hash", 117, [], { 15: "0" }),
      ...(includeSameNameCardClusters ? [
        officialGeneralRow(sameNameBaseCard, "足利尊氏", 84, [], {
          5: "1", 8: "1", 11: "0", 13: "1", 15: "0", 16: "934", 17: "10", 18: "8", 22: "966"
        }),
        officialGeneralRow(sameNameReskinCard, "足利尊氏", 197, [], {
          5: "1", 8: "EX", 11: "1", 13: "1", 15: "0", 16: "934", 17: "10", 18: "8", 22: "966"
        }),
        officialGeneralRow(sameNameDistinctCard, "足利尊氏", 108, [], {
          5: "1", 8: "PL", 11: "2", 13: "1", 15: "0", 16: "934", 17: "10", 18: "8", 22: "966"
        })
      ] : [])
    ]
  });
}

async function testRefreshWritesAtomicSnapshot() {
  const root = await mkdtemp(join(tmpdir(), "leaderboard-refresh-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot);
    const logs = [];
    const originalLog = console.log;
    let snapshot;
    let battleFestival;
    try {
      console.log = (...args) => logs.push(args.join(" "));
      ({ snapshot, battleFestival } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: true }));
    } finally {
      console.log = originalLog;
    }
    const outputText = await readFile(outputPath, "utf8");
    const output = JSON.parse(outputText);
    const tierListText = await readFile(join(root, "published", "tier-list-snapshot.json"), "utf8");
    const tierList = JSON.parse(tierListText);
    const tierListConfigsText = await readFile(join(root, "published", "tier-list-configs.json"), "utf8");
    const tierListConfigs = JSON.parse(tierListConfigsText);
    const battleFestivalText = await readFile(join(root, "published", "battle-festival-snapshot.json"), "utf8");
    const battleFestivalSnapshot = JSON.parse(battleFestivalText);
    const battleFestivalConfigsText = await readFile(join(root, "published", "battle-festival-configs.json"), "utf8");
    const battleFestivalConfigs = JSON.parse(battleFestivalConfigsText);

    assert.equal(snapshot.metadata.sourceRunId, 1);
    assert.equal(battleFestival.status, "empty");
    assert.equal(battleFestival.sourceRunId, 0);
    assert.equal(output.metadata.sourceKind, "server_leaderboard");
    assert.equal(output.tierRows.length, 2);
    assert.equal(output.clusterRows.length, 2);
    assert.equal(tierList.tierRows.length, 2);
    assert.equal(tierList.clusterRows.length, 2);
    assert.equal(tierList.tierRows[0].deckConfig, undefined);
    assert.equal(battleFestivalSnapshot.metadata.sourceRunId, 0);
    assert.equal(battleFestivalSnapshot.metadata.sourceKind, "battle_festival");
    assert.equal(battleFestivalSnapshot.metadata.targetVersion, output.metadata.targetVersion);
    assert.equal(battleFestivalSnapshot.metadata.dateFrom, output.metadata.dateFrom);
    assert.equal(battleFestivalSnapshot.metadata.dateTo, output.metadata.dateTo);
    assert.equal(battleFestivalSnapshot.metadata.sampleSize, 0);
    assert.equal(battleFestivalSnapshot.tierRows.length, 0);
    assert.equal(battleFestivalSnapshot.clusterRows.length, 0);
    assert.deepEqual(battleFestivalConfigs.deckConfigs, {});
    assert.deepEqual(battleFestivalConfigs.clusterConfigs, {});
    assert.ok(tierListConfigs.deckConfigs[output.tierRows[0].deckId].strategies.length > 0);
    assert.ok(tierListConfigs.clusterConfigs[output.clusterRows[0].deckId].schoolStages.length > 0);
    assert.equal(output.home.tierRows.length, 2);
    assert.match(output.home.tierRows[0].deckName, /バランスデッキ$/);
    assert.equal(output.home.tierRows[0].sampleSize, 10);
    assert.equal(output.home.tierRows[0].rankScore, 1);
    assert.equal(output.home.tierRows[1].sampleSize, 6);
    assert.equal(output.home.tierRows[1].rankScore, 2);
    assert.ok(output.home.tierRows[0].sourceRank > output.home.tierRows[1].sourceRank);
    const multiVariantCluster = output.clusterRows.find((row) => row.sampleSize === 6);
    assert.ok(multiVariantCluster);
    assert.equal(multiVariantCluster.clusterVariants.length, 2);
    assert.equal(multiVariantCluster.clusterVariants.reduce((sum, row) => sum + row.sampleSize, 0), 6);
    assert.equal(multiVariantCluster.winRate, 83.3);
    assert.equal(multiVariantCluster.playerAverageWinRate, 66.7);
    assert.notEqual(multiVariantCluster.playerAverageWinRate, multiVariantCluster.winRate);
    assert.equal(output.tierRows[0].deckCards[0].cost, "1.0");
    assert.equal(output.tierRows[0].deckCards[0].unitType, "槍兵");
    assert.ok(logs.some((line) => line.includes("repairedCardUnitType value=妲嶅叺 repaired=槍兵")));
    assert.equal(output.tierRows[0].deckCards[0].force, "6");
    assert.equal(output.tierRows[0].deckCards[0].intelligence, "3");
    const skillCard = output.tierRows.flatMap((row) => row.deckCards).find((card) => card.cardId === "legacy-card-a1");
    assert.ok(skillCard);
    assert.deepEqual(skillCard.skills, ["伏兵", "気合"]);
    const noSkillCard = output.tierRows.flatMap((row) => row.deckCards).find((card) => card.cardId === "card-a2");
    assert.ok(noSkillCard);
    assert.deepEqual(noSkillCard.skills, []);
    const plCard = output.tierRows.flatMap((row) => row.deckCards).find((card) => card.cardId === "card-b2");
    assert.ok(plCard);
    assert.equal(plCard.name, "Delta");
    assert.equal(plCard.imageAlt, "Delta");
    assert.equal(plCard.faction, "\u84bc");
    const hashNamedCard = output.tierRows.flatMap((row) => row.deckCards).find((card) => card.cardId === hashFallbackCard);
    assert.ok(hashNamedCard);
    assert.equal(hashNamedCard.name, "Official Hash");
    assert.equal(hashNamedCard.imageAlt, "Official Hash");
    assert.equal(hashNamedCard.cost, "1.0");
    assert.equal(hashNamedCard.unitType, "槍兵");
    assert.equal(JSON.stringify(output).includes("Unknown Card"), false);
    assert.equal(unknownFactionCount(output), 0);
    assert.equal(unknownFactionCount(tierList), 0);
    assert.ok(output.tierRows.some((row) => row.deckConfig.strategies.length > 0));
    assert.ok(output.tierRows.some((row) => row.deckConfig.schoolStages.length > 0));
    assert.ok(output.tierRows.some((row) => row.deckConfig.unfavorableMatchups.length > 0));
    const stageWithMatch = output.tierRows.flatMap((row) => row.deckConfig.schoolStages)
      .find((item) => item.highlightMatchUrl);
    assert.ok(stageWithMatch);
    assert.equal(stageWithMatch.highlightMatchUrl, "https://eiketsu.example.test/play/1");
    assert.match(stageWithMatch.highlightMatchLabel, /2026-05-21/);
    assert.ok(output.clusterRows.some((row) => row.deckConfig.strategies.length > 0));
    assert.ok(output.clusterRows.some((row) => row.deckConfig.schoolStages.length > 0));
    assert.ok(output.clusterRows.some((row) => row.deckConfig.unfavorableMatchups.length > 0));
    assert.ok(output.clusterRows.flatMap((row) => row.deckConfig.schoolStages)
      .some((item) => item.highlightMatchUrl === "https://eiketsu.example.test/play/1"));
    assert.ok(output.home.tierRows.some((row) => row.deckConfig.strategies.length > 0));
    assert.equal(/token|cookie|secret|C:\\|E:\\/.test(outputText), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshRejectsMissingDeclaredFormalRowsButAllowsDeclaredZeroRows() {
  const root = await mkdtemp(join(tmpdir(), "leaderboard-missing-formal-rows-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");
  const runsPath = join(legacyRoot, "tables", "server_leaderboard_runs.jsonl");
  const rowsPath = join(legacyRoot, "tables", "server_leaderboard_rows.jsonl");

  try {
    await createLegacyFixture(legacyRoot);
    const runs = (await readFile(runsPath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    runs[0].row_count = 0;
    await writeJsonl(runsPath, runs);
    await writeJsonl(rowsPath, []);

    const { snapshot } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });
    assert.equal(snapshot.tierRows.length, 0);
    assert.equal(snapshot.clusterRows.length, 0);

    const publishedBefore = await readFile(outputPath, "utf8");
    const tierListPath = join(root, "published", "tier-list-snapshot.json");
    const tierListBefore = await readFile(tierListPath, "utf8");
    runs[0].row_count = 5;
    await writeJsonl(runsPath, runs);

    await assert.rejects(
      refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false }),
      /Ready leaderboard run 1 declares 5 rows but no eligible deck or archetype rows were exported\./
    );
    assert.equal(await readFile(outputPath, "utf8"), publishedBefore);
    assert.equal(await readFile(tierListPath, "utf8"), tierListBefore);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testReleaseDayKeepsEmptyLeaderboardSeparateFromHistory() {
  const root = await mkdtemp(join(tmpdir(), "leaderboard-release-day-"));
  const legacyRoot = join(root, "legacy-service");
  const tables = join(legacyRoot, "tables");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");
  const options = { legacyRoot, outputPath, logDiagnostics: false };
  const previous = { id: 1, target_version: "Ver.3.5.0J", date_from: "2026-10-08", date_to: "2026-10-17" };
  const current = { id: 2, target_version: "Ver.3.6.0A", date_from: "2026-12-16", date_to: "2026-12-16" };
  const runsPath = join(tables, "server_leaderboard_runs.jsonl");
  try {
    await createLegacyFixture(legacyRoot);
    // All existing leaderboard rows belong to run 1. Config timestamps may be absent.
    await writeJsonl(join(tables, "server_share_config.jsonl"), [previous, current]);
    await writeJsonl(runsPath, [
      { ...previous, status: "ready", row_count: 5 },
      { ...current, status: "ready", row_count: 0 }
    ]);
    const { snapshot, versionManifest } = await refreshLeaderboardSnapshot(options);
    assert.equal(snapshot.metadata.targetVersion, current.target_version);
    assert.equal(snapshot.metadata.sourceRunId, current.id);
    assert.equal(snapshot.metadata.sampleSize, 0);
    assert.deepEqual(snapshot.tierRows, []);
    assert.deepEqual(snapshot.clusterRows, []);
    assert.deepEqual(snapshot.home.featuredCards, []);
    assert.deepEqual(versionManifest.versions.map((item) => item.targetVersion), [current.target_version]);

    const { versionManifest: all } = await refreshLeaderboardSnapshot({ ...options, buildAllVersionArtifacts: true });
    const [active, historical] = all.versions;
    assert.equal(active.targetVersion, current.target_version);
    assert.equal(active.tierRows, 0);
    assert.equal(historical.targetVersion, previous.target_version);
    assert.equal(historical.tierRows, 2);

    // A missing run must not publish old analysis data as the current leaderboard.
    const published = await readFile(outputPath, "utf8");
    await writeJsonl(runsPath, [{ ...previous, status: "ready" }, { ...current, status: "running" }]);
    await writeJsonl(join(tables, "analysis_runs.jsonl"), [
      { ...previous, status: "completed", counts_json: { deck_groups_exported: 1 } }
    ]);
    await writeJsonl(join(tables, "analysis_deck_stats.jsonl"), [
      { analysis_run_id: 1, sample_scope: "all_players", deck_fingerprint: deckA, sample_count: 1 }
    ]);
    const missing = /No ready leaderboard run for Ver\.3\.6\.0A/;
    await assert.rejects(refreshLeaderboardSnapshot(options), missing);
    await assert.rejects(buildLeaderboardVersionManifest({ legacyRoot }), missing);
    assert.equal(await readFile(outputPath, "utf8"), published);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshAllowsDeclaredRowsWithoutDisplayableRows() {
  const root = await mkdtemp(join(tmpdir(), "leaderboard-nondisplayable-formal-rows-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");
  const runsPath = join(legacyRoot, "tables", "server_leaderboard_runs.jsonl");
  const rowsPath = join(legacyRoot, "tables", "server_leaderboard_rows.jsonl");

  try {
    await createLegacyFixture(legacyRoot);
    const runs = (await readFile(runsPath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const rows = (await readFile(rowsPath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .slice(0, 4);
    runs[0].row_count = 4;
    rows[0].rank_scope = "top";
    rows[1].cluster_enabled = 1;
    rows[2].cluster_enabled = 0;
    rows[3].row_type = "summary";
    await writeJsonl(runsPath, runs);
    await writeJsonl(rowsPath, rows);

    const { snapshot } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });
    const tierList = JSON.parse(await readFile(join(root, "published", "tier-list-snapshot.json"), "utf8"));

    assert.equal(snapshot.metadata.sourceRunId, 1);
    assert.equal(snapshot.metadata.targetVersion, "Ver.test");
    assert.equal(snapshot.metadata.sampleSize, 0);
    assert.deepEqual(snapshot.tierRows, []);
    assert.deepEqual(snapshot.clusterRows, []);
    assert.deepEqual(snapshot.home.tierRows, []);
    assert.deepEqual(tierList.tierRows, []);
    assert.deepEqual(tierList.clusterRows, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshWritesCurrentVersionManifestByDefault() {
  const root = await mkdtemp(join(tmpdir(), "leaderboard-version-refresh-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot, { includeOldVersion: true });
    const { versionManifest } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });
    const manifest = JSON.parse(await readFile(join(root, "published", "version-manifest.json"), "utf8"));

    assert.equal(versionManifest.versions.length, 1);
    assert.equal(versionManifest.artifactMode, "current_only");
    assert.equal(manifest.currentTargetVersion, "Ver.test");
    assert.deepEqual(manifest.versions.map((item) => item.targetVersion), ["Ver.test"]);
    await assert.rejects(
      readFile(join(root, "published", "versions", "Ver.old", "leaderboard-snapshot.json"), "utf8"),
      { code: "ENOENT" }
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshSeparatesDistinctSameNameCards() {
  const root = await mkdtemp(join(tmpdir(), "leaderboard-same-name-cluster-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot, { includeSameNameCardClusters: true });
    await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });
    const output = JSON.parse(await readFile(outputPath, "utf8"));
    const sameNameRows = output.clusterRows.filter((row) => row.deckName.startsWith("足利尊氏"));

    assert.equal(sameNameRows.length, 2);
    const reskinRow = sameNameRows.find((row) => row.clusterVariants.some((variant) => variant.deckCards[0].cardId === sameNameReskinCard));
    const distinctRow = sameNameRows.find((row) => row.clusterVariants.some((variant) => variant.deckCards[0].cardId === sameNameDistinctCard));
    assert.ok(reskinRow);
    assert.ok(distinctRow);
    assert.notEqual(reskinRow.deckId, distinctRow.deckId);
    assert.equal(reskinRow.sampleSize, 7);
    assert.deepEqual(
      reskinRow.clusterVariants.map((variant) => variant.deckCards[0].cardId).sort(),
      [sameNameBaseCard, sameNameReskinCard].sort()
    );
    assert.equal(distinctRow.sampleSize, 3);
    assert.deepEqual(
      distinctRow.clusterVariants.map((variant) => variant.deckCards[0].cardId),
      [sameNameDistinctCard]
    );

    const reskinStrategyCardIds = reskinRow.deckConfig.strategies.map((item) => item.cardId);
    const distinctStrategyCardIds = distinctRow.deckConfig.strategies.map((item) => item.cardId);
    assert.ok(reskinStrategyCardIds.includes(sameNameBaseCard));
    assert.ok(reskinStrategyCardIds.includes(sameNameReskinCard));
    assert.equal(reskinStrategyCardIds.includes(sameNameDistinctCard), false);
    assert.deepEqual(distinctStrategyCardIds, [sameNameDistinctCard]);
    assert.equal(JSON.stringify(output).includes("sameNameClusterIdentity"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshWritesAllVersionedArtifactsWhenEnabled() {
  const root = await mkdtemp(join(tmpdir(), "leaderboard-version-refresh-all-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot, { includeOldVersion: true });
    const { versionManifest } = await refreshLeaderboardSnapshot({
      legacyRoot,
      outputPath,
      logDiagnostics: false,
      buildAllVersionArtifacts: true
    });
    const manifest = JSON.parse(await readFile(join(root, "published", "version-manifest.json"), "utf8"));
    const currentSnapshot = JSON.parse(await readFile(join(root, "published", "versions", "Ver.test", "leaderboard-snapshot.json"), "utf8"));
    const oldSnapshot = JSON.parse(await readFile(join(root, "published", "versions", "Ver.old", "leaderboard-snapshot.json"), "utf8"));
    const oldTierList = JSON.parse(await readFile(join(root, "published", "versions", "Ver.old", "tier-list-snapshot.json"), "utf8"));
    const oldMatchSearch = JSON.parse(await readFile(join(root, "published", "versions", "Ver.old", "match-search-index.json"), "utf8"));

    assert.equal(versionManifest.versions.length, 2);
    assert.equal(manifest.currentTargetVersion, "Ver.test");
    assert.deepEqual(manifest.versions.map((item) => item.targetVersion), ["Ver.test", "Ver.old"]);
    assert.equal(currentSnapshot.metadata.sourceRunId, 1);
    assert.equal(currentSnapshot.tierRows.length, 2);
    assert.equal(currentSnapshot.metadata.targetVersion, "Ver.test");
    assert.equal(oldSnapshot.metadata.sourceRunId, 3);
    assert.equal(oldSnapshot.tierRows.length, 1);
    assert.equal(oldSnapshot.metadata.targetVersion, "Ver.old");
    assert.equal(oldTierList.metadata.targetVersion, "Ver.old");
    assert.equal(oldMatchSearch.metadata.targetVersion, "Ver.old");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshCliPrintsVersionManifest() {
  const root = await mkdtemp(join(tmpdir(), "leaderboard-refresh-cli-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");
  const scriptPath = fileURLToPath(new URL("./refresh-snapshot.mjs", import.meta.url));

  try {
    await createLegacyFixture(legacyRoot, { includeOldVersion: true });
    const { stdout } = await execFileAsync(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        LEADERBOARD_LEGACY_ROOT: legacyRoot,
        LEADERBOARD_SNAPSHOT_FILE: outputPath,
        LEADERBOARD_VERSION_MANIFEST_FILE: join(root, "published", "version-manifest.json"),
        LEADERBOARD_VERSION_OUTPUT_DIR: join(root, "published", "versions"),
        LEADERBOARD_BUILD_ALL_VERSION_ARTIFACTS: "1"
      },
      maxBuffer: 1024 * 1024 * 16
    });
    const manifest = JSON.parse(await readFile(join(root, "published", "version-manifest.json"), "utf8"));

    assert.match(stdout, /versions=2 manifest=/);
    assert.equal(manifest.versions.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshWritesBattleFestivalSnapshot() {
  const root = await mkdtemp(join(tmpdir(), "battle-festival-refresh-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot, { includeBattleFestival: true });
    const { snapshot, battleFestival } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });
    const battleFestivalText = await readFile(join(root, "published", "battle-festival-snapshot.json"), "utf8");
    const battleFestivalSnapshot = JSON.parse(battleFestivalText);
    const battleFestivalConfigsText = await readFile(join(root, "published", "battle-festival-configs.json"), "utf8");
    const battleFestivalConfigs = JSON.parse(battleFestivalConfigsText);

    assert.equal(snapshot.metadata.sourceRunId, 1);
    assert.equal(battleFestival.status, "completed");
    assert.equal(battleFestival.sourceRunId, 2);
    assert.equal(battleFestivalSnapshot.metadata.sourceRunId, 2);
    assert.equal(battleFestivalSnapshot.metadata.sourceKind, "battle_festival");
    assert.equal(battleFestivalSnapshot.metadata.dateFrom, "2026-06-10");
    assert.equal(battleFestivalSnapshot.metadata.dateTo, "2026-06-14");
    assert.equal(battleFestivalSnapshot.tierRows.length, 1);
    assert.ok(battleFestivalConfigs.deckConfigs[battleFestivalSnapshot.tierRows[0].deckId]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshBuildsBattleFestivalSnapshotFromMatches() {
  const root = await mkdtemp(join(tmpdir(), "battle-festival-matches-refresh-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot, {
      includeBattleFestivalMatches: true,
      battleFestivalUploadScope: {
        upload: {
          id: 74,
          package_id: "pkg-battle-source",
          match_count: 4,
          imported_match_count: 2,
          date_from: "2026-05-24",
          date_to: "2026-05-25",
          festival_date_from: "2026-06-14",
          festival_date_to: "2026-06-14",
          created_at: "2026-06-14T02:06:00Z"
        },
        package: {
          package_id: "pkg-battle-source",
          festival_date_from: "2026-05-24",
          festival_date_to: "2026-05-25"
        }
      }
    });
    const { battleFestival } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });
    const battleFestivalText = await readFile(join(root, "published", "battle-festival-snapshot.json"), "utf8");
    const battleFestivalSnapshot = JSON.parse(battleFestivalText);

    assert.equal(battleFestival.status, "completed");
    assert.equal(battleFestival.sourceRunId, 0);
    assert.equal(battleFestivalSnapshot.metadata.sourceKind, "battle_festival");
    assert.equal(battleFestivalSnapshot.metadata.sourceUploadId, 74);
    assert.equal(battleFestivalSnapshot.metadata.sourcePackageId, "pkg-battle-source");
    assert.equal(battleFestivalSnapshot.metadata.sourceImportedMatchCount, 2);
    assert.equal(battleFestivalSnapshot.metadata.sourceMatchCount, 4);
    assert.equal(battleFestivalSnapshot.metadata.sourceUploadCreatedAt, "2026-06-14T02:06:00Z");
    assert.equal(battleFestivalSnapshot.metadata.periodSourceUploadId, 74);
    assert.equal(battleFestivalSnapshot.metadata.periodSourcePackageId, "pkg-battle-source");
    assert.equal(battleFestivalSnapshot.metadata.periodStatus, "official");
    assert.equal(battleFestivalSnapshot.metadata.festivalPeriodSource, "official");
    assert.equal(battleFestivalSnapshot.metadata.dateFrom, "2026-05-24");
    assert.equal(battleFestivalSnapshot.metadata.dateTo, "2026-05-25");
    assert.equal(battleFestivalSnapshot.metadata.sampleSize, 2);
    assert.equal(battleFestivalSnapshot.tierRows.length, 2);
    assert.ok(battleFestivalSnapshot.tierRows.some((row) => row.deckId === battleDeckA));
    assert.ok(battleFestivalSnapshot.tierRows.some((row) => row.deckId === battleDeckB));
    const battleDeckRow = battleFestivalSnapshot.tierRows.find((row) => row.deckId === battleDeckA);
    assert.equal(battleDeckRow.imageUrl, `https://image.eiketsu-taisen.net/general/card_small/${battleCardA}.jpg`);
    assert.equal(battleDeckRow.deckCards[0].imageUrl, `https://image.eiketsu-taisen.net/general/card_small/${battleCardA}.jpg`);
    assert.deepEqual(
      battleFestivalSnapshot.battleFestival.campShare.map((item) => item.camp).sort(),
      ["\u5468\u8ecd", "\u6bb7\u8ecd"].sort()
    );
    const yinCamp = battleFestivalSnapshot.battleFestival.campShare.find((item) => item.camp === "\u6bb7\u8ecd");
    const zhouCamp = battleFestivalSnapshot.battleFestival.campShare.find((item) => item.camp === "\u5468\u8ecd");
    assert.equal(yinCamp.sampleSize, 1);
    assert.equal(yinCamp.winRate, 100);
    assert.equal(zhouCamp.sampleSize, 1);
    assert.equal(zhouCamp.winRate, 0);
    const yinRows = battleFestivalSnapshot.battleFestival.rowsByCamp["\u6bb7\u8ecd"].tierRows;
    const zhouRows = battleFestivalSnapshot.battleFestival.rowsByCamp["\u5468\u8ecd"].tierRows;
    assert.equal(yinRows.length, 1);
    assert.equal(zhouRows.length, 1);
    assert.equal(yinRows[0].deckId, battleDeckA);
    assert.equal(yinRows[0].battleCamp, "\u6bb7\u8ecd");
    assert.equal(yinRows[0].winRate, 100);
    assert.equal(zhouRows[0].deckId, battleDeckB);
    assert.equal(zhouRows[0].battleCamp, "\u5468\u8ecd");
    assert.equal(zhouRows[0].winRate, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshBuildsCannaeFestivalWithOnlyCurrentPeriodMatches() {
  const root = await mkdtemp(join(tmpdir(), "battle-festival-cannae-refresh-"));
  const legacyRoot = join(root, "legacy-service");
  const tableRoot = join(legacyRoot, "tables");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot, {
      battleFestivalUploadScopes: [
        {
          upload: { id: 76, target_version: "Ver.3.5.0F", date_from: "2026-08-14", date_to: "2026-08-16" },
          package: { target_version: "Ver.3.5.0F", festival_date_from: "2026-08-14", festival_date_to: "2026-08-16" }
        },
        {
          upload: { id: 75, target_version: "Ver.3.5.0G", date_from: "2026-09-12", date_to: "2026-09-12" },
          package: { target_version: "Ver.3.5.0G", festival_date_from: "2026-09-11", festival_date_to: "2026-09-13" }
        }
      ]
    });
    await writeJsonl(join(tableRoot, "server_share_config.jsonl"), [
      { id: 1, target_version: "Ver.3.5.0G", date_from: "2026-08-19", date_to: "2026-09-12" }
    ]);
    await writeJsonl(join(tableRoot, "server_leaderboard_runs.jsonl"), [
      { id: 1, status: "ready", target_version: "Ver.3.5.0G", date_from: "2026-08-19", date_to: "2026-09-12", include_solo: 0, include_battle_festival: 0 }
    ]);
    // 本期首尾日均纳入；旧期、日期越界、旧版本和全国对战均排除。
    const matches = [
      [2, "Ver.3.5.0G", "2026-09-11", "戦祭り"],
      [3, "Ver.3.5.0G", "2026-09-12", "戦祭り"],
      [4, "Ver.3.5.0G", "2026-09-13", "戦祭り"],
      [5, "Ver.3.5.0F", "2026-08-14", "戦祭り"],
      [6, "Ver.3.5.0G", "2026-09-10", "戦祭り"],
      [7, "Ver.3.5.0G", "2026-09-14", "戦祭り"],
      [8, "Ver.3.5.0F", "2026-09-12", "戦祭り"],
      [9, "Ver.3.5.0G", "2026-09-12", "全国対戦"]
    ].map(([id, version, day, mode]) => ({ id, version, mode, played_at: `${day} 12:00` }));
    await writeJsonl(join(tableRoot, "matches.jsonl"), matches);
    const decks = matches.flatMap((match) => [
      { id: match.id * 2, match_id: match.id, side_index: 0, deck_fingerprint: battleDeckA },
      { id: match.id * 2 + 1, match_id: match.id, side_index: 1, deck_fingerprint: battleDeckB }
    ]);
    await writeJsonl(join(tableRoot, "match_decks.jsonl"), decks);
    await writeJsonl(join(tableRoot, "match_deck_units.jsonl"), decks.flatMap((deck) => (
      deckUnitRows(deck.id * 2, deck.id, deck.deck_fingerprint)
    )));
    await writeJsonl(join(tableRoot, "match_sides.jsonl"), matches.flatMap((match) => [
      matchSide(match.id * 2, match.id, 0, "win", `cannae-${match.id}`, { [battleCampKey]: "カルタゴ軍" }),
      matchSide(match.id * 2 + 1, match.id, 1, "loss", `rome-${match.id}`, { [battleCampKey]: "ローマ軍" })
    ]));

    const { battleFestival } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });
    const snapshot = JSON.parse(await readFile(join(root, "published", "battle-festival-snapshot.json"), "utf8"));

    assert.equal(battleFestival.status, "completed");
    assert.equal(snapshot.metadata.targetVersion, "Ver.3.5.0G");
    assert.equal(snapshot.metadata.sourceUploadId, 75);
    assert.equal(snapshot.metadata.periodSourceUploadId, 75);
    assert.equal(snapshot.metadata.periodStatus, "official");
    assert.equal(snapshot.metadata.festivalPeriodSource, "official");
    assert.equal(snapshot.metadata.dateFrom, "2026-09-11");
    assert.equal(snapshot.metadata.dateTo, "2026-09-13");
    assert.equal(snapshot.metadata.sampleSize, 6);
    assert.deepEqual(snapshot.battleFestival.camps.slice().sort(), ["カルタゴ軍", "ローマ軍"].sort());
    for (const [camp, deckId, winRate] of [["カルタゴ軍", battleDeckA, 100], ["ローマ軍", battleDeckB, 0]]) {
      const share = snapshot.battleFestival.campShare.find((item) => item.camp === camp);
      assert.equal(share.sampleSize, 3);
      assert.equal(share.share, 50);
      assert.equal(share.winRate, winRate);
      const rows = snapshot.battleFestival.rowsByCamp[camp].tierRows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].deckId, deckId);
      assert.equal(rows[0].battleCamp, camp);
      assert.equal(rows[0].winRate, winRate);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshBuildsSuikodenUnifiedFestivalWithElevenCostDecks() {
  const root = await mkdtemp(join(tmpdir(), "battle-festival-suikoden-refresh-"));
  const legacyRoot = join(root, "legacy-service");
  const tableRoot = join(legacyRoot, "tables");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");
  const unifiedDeck = [battleCardA, battleCardB, battleCardC, battleCardD].join(",");

  try {
    await createLegacyFixture(legacyRoot, {
      battleFestivalUploadScopes: [
        {
          upload: { id: 76, target_version: "Ver.3.5.0G", date_from: "2026-09-11", date_to: "2026-09-13" },
          package: { target_version: "Ver.3.5.0G", festival_date_from: "2026-09-11", festival_date_to: "2026-09-13" }
        },
        {
          upload: { id: 75, target_version: "Ver.3.5.0J", date_from: "2026-10-17", date_to: "2026-10-17" },
          package: { target_version: "Ver.3.5.0J", festival_date_from: "2026-10-16", festival_date_to: "2026-10-18" }
        }
      ]
    });
    await writeJsonl(join(tableRoot, "server_share_config.jsonl"), [
      { id: 1, target_version: "Ver.3.5.0J", date_from: "2026-10-08", date_to: "2026-10-17" }
    ]);
    await writeJsonl(join(tableRoot, "server_leaderboard_runs.jsonl"), [
      { id: 1, status: "ready", target_version: "Ver.3.5.0J", date_from: "2026-10-08", date_to: "2026-10-17", include_solo: 0, include_battle_festival: 0 }
    ]);
    // 统一战不要求阵营；只统计本期 J 版战祭，并保留完整官方周期。
    const matches = [
      [2, "Ver.3.5.0J", "2026-10-16", "戦祭り"],
      [3, "Ver.3.5.0J", "2026-10-17", "戦祭り"],
      [4, "Ver.3.5.0J", "2026-10-18", "戦祭り"],
      [5, "Ver.3.5.0G", "2026-09-12", "戦祭り"],
      [6, "Ver.3.5.0J", "2026-10-15", "戦祭り"],
      [7, "Ver.3.5.0J", "2026-10-19", "戦祭り"],
      [8, "Ver.3.5.0H", "2026-10-17", "戦祭り"],
      [9, "Ver.3.5.0J", "2026-10-17", "全国対戦"]
    ].map(([id, version, day, mode]) => ({ id, version, mode, played_at: `${day} 12:00` }));
    await writeJsonl(join(tableRoot, "matches.jsonl"), matches);
    const decks = matches.flatMap((match) => [0, 1].map((sideIndex) => ({
      id: match.id * 2 + sideIndex, match_id: match.id, side_index: sideIndex, deck_fingerprint: unifiedDeck
    })));
    await writeJsonl(join(tableRoot, "match_decks.jsonl"), decks);
    await writeJsonl(join(tableRoot, "match_deck_units.jsonl"), decks.flatMap((deck) => (
      deckUnitRows(deck.id * 4, deck.id, unifiedDeck)
    )));
    await writeJsonl(join(tableRoot, "match_sides.jsonl"), matches.flatMap((match) => [
      matchSide(match.id * 2, match.id, 0, "win", `suikoden-${match.id}`),
      matchSide(match.id * 2 + 1, match.id, 1, "loss", `opponent-${match.id}`)
    ]));
    const catalogPath = join(legacyRoot, "cards", "card_catalog.json");
    const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
    const costs = { [battleCardA]: "3.0", [battleCardB]: "3.0", [battleCardC]: "3.0", [battleCardD]: "2.0" };
    for (const card of catalog.cards) {
      if (costs[card.hash_id]) card.cost = costs[card.hash_id];
    }
    await writeJson(catalogPath, catalog);

    const { battleFestival } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });
    const snapshot = JSON.parse(await readFile(join(root, "published", "battle-festival-snapshot.json"), "utf8"));

    assert.equal(battleFestival.status, "completed");
    assert.equal(snapshot.metadata.targetVersion, "Ver.3.5.0J");
    assert.equal(snapshot.metadata.sourceUploadId, 75);
    assert.equal(snapshot.metadata.periodStatus, "official");
    assert.equal(snapshot.metadata.festivalPeriodSource, "official");
    assert.equal(snapshot.metadata.dateFrom, "2026-10-16");
    assert.equal(snapshot.metadata.dateTo, "2026-10-18");
    assert.equal(snapshot.metadata.sampleSize, 6);
    assert.deepEqual(snapshot.battleFestival.camps, []);
    assert.deepEqual(snapshot.battleFestival.campShare, []);
    assert.deepEqual(snapshot.battleFestival.rowsByCamp, {});
    assert.equal(snapshot.tierRows.length, 1);
    assert.equal(snapshot.tierRows[0].deckId, unifiedDeck);
    assert.equal(snapshot.tierRows[0].winRate, 50);
    assert.equal(snapshot.tierRows[0].deckCards.length, 4);
    assert.equal(snapshot.tierRows[0].deckCards.reduce((sum, card) => sum + Number(card.cost), 0), 11);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshSkipsSingleDayBattleFestivalWithoutOfficialPeriod() {
  const root = await mkdtemp(join(tmpdir(), "battle-festival-single-day-skip-refresh-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot, {
      includeBattleFestivalMatches: true,
      includeBattleFestivalOpenPeriodStartMatch: true,
      battleFestivalUploadScope: {
        upload: {
          id: 76,
          package_id: "pkg-battle-single-day",
          match_count: 2,
          imported_match_count: 2,
          date_from: "2026-05-24",
          date_to: "2026-05-24",
          festival_date_from: "",
          festival_date_to: "",
          created_at: "2026-05-24T06:19:12Z"
        },
        package: {
          package_id: "pkg-battle-single-day",
          mode_scope: "battle_festival",
          festival_date_from: "",
          festival_date_to: ""
        }
      }
    });
    const { battleFestival } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });

    assert.equal(battleFestival.status, "skipped_missing_official_period");
    assert.equal(battleFestival.reason, "official battle festival period is not available");
    await assert.rejects(
      () => readFile(join(root, "published", "battle-festival-snapshot.json"), "utf8"),
      { code: "ENOENT" }
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshSkipsMultiDayBattleFestivalWithoutOfficialSource() {
  const root = await mkdtemp(join(tmpdir(), "battle-festival-untrusted-period-skip-refresh-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot, {
      includeBattleFestivalMatches: true,
      battleFestivalUploadScope: {
        upload: {
          id: 77,
          package_id: "pkg-battle-untrusted-period",
          match_count: 2,
          imported_match_count: 2,
          date_from: "2026-06-12",
          date_to: "2026-06-13",
          festival_date_from: "2026-06-12",
          festival_date_to: "2026-06-13",
          festival_period_source: "",
          created_at: "2026-06-13T06:19:12Z"
        },
        package: {
          package_id: "pkg-battle-untrusted-period",
          mode_scope: "battle_festival",
          festival_date_from: "2026-06-12",
          festival_date_to: "2026-06-13",
          festival_period_source: ""
        }
      }
    });
    const { battleFestival } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });

    assert.equal(battleFestival.status, "skipped_missing_official_period");
    assert.equal(battleFestival.reason, "official battle festival period is not available");
    await assert.rejects(
      () => readFile(join(root, "published", "battle-festival-snapshot.json"), "utf8"),
      { code: "ENOENT" }
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshUsesEarlierOfficialPeriodForLatestSingleDayBattleFestivalUpload() {
  const root = await mkdtemp(join(tmpdir(), "battle-festival-official-period-refresh-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot, {
      includeBattleFestivalMatches: true,
      includeBattleFestivalOpenPeriodStartMatch: true,
      battleFestivalUploadScopes: [
        {
          upload: {
            id: 78,
            package_id: "pkg-battle-official-period",
            match_count: 2,
            imported_match_count: 2,
            date_from: "2026-05-24",
            date_to: "2026-05-24",
            festival_date_from: "2026-05-22",
            festival_date_to: "2026-05-24",
            created_at: "2026-05-24T05:19:12Z"
          },
          package: {
            package_id: "pkg-battle-official-period",
            mode_scope: "battle_festival",
            festival_date_from: "2026-05-22",
            festival_date_to: "2026-05-24"
          }
        },
        {
          upload: {
            id: 80,
            package_id: "pkg-battle-single-day-manifest",
            match_count: 2,
            imported_match_count: 2,
            date_from: "2026-05-24",
            date_to: "2026-05-24",
            festival_date_from: "2026-05-24",
            festival_date_to: "2026-05-24",
            created_at: "2026-05-24T06:19:12Z"
          },
          package: {
            package_id: "pkg-battle-single-day-manifest",
            mode_scope: "battle_festival",
            festival_date_from: "2026-05-24",
            festival_date_to: "2026-05-24",
            festival_period_source: ""
          }
        }
      ]
    });
    const { battleFestival } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });
    const battleFestivalText = await readFile(join(root, "published", "battle-festival-snapshot.json"), "utf8");
    const battleFestivalSnapshot = JSON.parse(battleFestivalText);

    assert.equal(battleFestival.status, "completed");
    assert.equal(battleFestivalSnapshot.metadata.sourceUploadId, 80);
    assert.equal(battleFestivalSnapshot.metadata.sourcePackageId, "pkg-battle-single-day-manifest");
    assert.equal(battleFestivalSnapshot.metadata.periodSourceUploadId, 78);
    assert.equal(battleFestivalSnapshot.metadata.periodSourcePackageId, "pkg-battle-official-period");
    assert.equal(battleFestivalSnapshot.metadata.periodStatus, "official");
    assert.equal(battleFestivalSnapshot.metadata.festivalPeriodSource, "official");
    assert.equal(battleFestivalSnapshot.metadata.dateFrom, "2026-05-22");
    assert.equal(battleFestivalSnapshot.metadata.dateTo, "2026-05-24");
    assert.equal(battleFestivalSnapshot.metadata.sampleSize, 4);
    const periodStartRow = battleFestivalSnapshot.battleFestival.meritRows.find((row) => row.playerName === "period-start-rank");
    assert.ok(periodStartRow);
    assert.equal(periodStartRow.highestMerit, 307822);
    assert.equal(periodStartRow.highestMeritSeenAt, "2026-05-22 13:00");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshBuildsBattleFestivalMeritRows() {
  const root = await mkdtemp(join(tmpdir(), "battle-festival-merit-refresh-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot, {
      includeBattleFestivalMatches: true,
      includeBattleFestivalMeritSamples: true,
      battleFestivalUploadScope: {
        upload: {
          id: 75,
          package_id: "pkg-battle-merit",
          match_count: 12,
          imported_match_count: 12,
          date_from: "2026-05-24",
          date_to: "2026-05-25",
          created_at: "2026-05-25T01:00:00Z"
        },
        package: {
          package_id: "pkg-battle-merit",
          mode_scope: "battle_festival",
          festival_date_from: "2026-05-24",
          festival_date_to: "2026-05-25"
        }
      }
    });
    await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });
    const battleFestivalText = await readFile(join(root, "published", "battle-festival-snapshot.json"), "utf8");
    const battleFestivalSnapshot = JSON.parse(battleFestivalText);
    const meritRows = battleFestivalSnapshot.battleFestival.meritRows;

    assert.ok(Array.isArray(meritRows));
    assert.equal(meritRows[0].playerName, "\u5358\u767a\u738b");
    assert.equal(meritRows[0].camp, "\u5468\u8ecd");
    assert.equal(meritRows[0].highestMerit, 999999);
    assert.equal(meritRows[0].meritSampleCount, 1);
    assert.equal(meritRows[0].observedMatchCount, 1);
    assert.equal(meritRows[0].unknownCount, 1);
    assert.equal(meritRows[0].winRate, 0);
    assert.equal(meritRows[0].decks[0].deckId, battleDeckB);
    assert.equal(meritRows[0].decks[0].sampleSize, 1);
    assert.equal(meritRows.some((row) => row.playerName === "odds-only"), false);
    assert.equal(meritRows.some((row) => row.highestMerit === 9.9), false);
    const saltRowIndex = meritRows.findIndex((row) => row.playerName === "\u5929\u304b\u3089\u304a\u5869");
    assert.ok(saltRowIndex > 0);
    assert.equal(meritRows[saltRowIndex].highestMerit, 124194);
    assert.equal(meritRows[saltRowIndex].highestMeritSeenAt, "2026-05-24 22:00");
    assert.equal(meritRows[saltRowIndex].meritSampleCount, 3);
    assert.equal(meritRows[saltRowIndex].observedMatchCount, 3);
    assert.equal(meritRows[saltRowIndex].unknownCount, 3);
    assert.equal(meritRows[saltRowIndex].winRate, 0);
    assert.equal(meritRows[saltRowIndex].decks.length, 2);
    assert.equal(meritRows[saltRowIndex].decks[0].deckId, battleDeckB);
    assert.equal(meritRows[saltRowIndex].decks[0].sampleSize, 2);
    assert.equal(meritRows[saltRowIndex].decks[0].deckCards[0].cardId, battleCardC);
    assert.equal(meritRows[saltRowIndex].decks[1].deckId, battleDeckA);
    assert.equal(meritRows[saltRowIndex].decks[1].sampleSize, 1);
    assert.equal(meritRows[saltRowIndex].pace.days.length, 2);
    assert.equal(meritRows[saltRowIndex].pace.days[0].date, "2026-05-24");
    assert.equal(meritRows[saltRowIndex].pace.days[0].meritGain, 122094);
    assert.equal(meritRows[saltRowIndex].pace.days[0].observedMinutes, 183);
    assert.equal(meritRows[saltRowIndex].pace.days[0].averageMinutesPerMatch, 91.5);
    assert.equal(meritRows[saltRowIndex].pace.days[0].meritPerHour, 40030.8);
    assert.equal(meritRows[saltRowIndex].pace.days[1].date, "2026-05-25");
    assert.equal(meritRows[saltRowIndex].pace.days[1].meritSampleCount, 1);
    assert.equal(meritRows[saltRowIndex].pace.days[1].observedMinutes, 3);
    assert.equal(meritRows[saltRowIndex].pace.samples[0].firstOfDay, true);
    assert.equal(meritRows[saltRowIndex].pace.samples[0].minutesSincePrevious, 3);
    assert.equal(meritRows[saltRowIndex].pace.samples[1].minutesSincePrevious, 180);
    assert.equal(meritRows[saltRowIndex].pace.samples[1].meritDelta, 122094);
    assert.equal(meritRows[saltRowIndex].pace.projection.basisType, "all_observed");
    assert.equal(meritRows[saltRowIndex].pace.projection.basis.meritPerHour, 39385.2);
    assert.ok(meritRows[saltRowIndex].pace.projection.projectedFinalMerit > 45000);
    const runnerRow = meritRows.find((row) => row.playerName === "\u6700\u65b0\u65e5\u30e9\u30f3\u30ca\u30fc");
    assert.ok(runnerRow);
    assert.equal(runnerRow.pace.days.length, 1);
    assert.equal(runnerRow.pace.days[0].date, "2026-05-25");
    assert.equal(runnerRow.pace.days[0].meritGain, 6000);
    assert.equal(runnerRow.pace.days[0].observedMinutes, 15);
    assert.equal(runnerRow.pace.days[0].averageMinutesPerMatch, 7.5);
    assert.equal(runnerRow.pace.days[0].meritPerHour, 24000);
    assert.equal(runnerRow.pace.samples[0].minutesSincePrevious, 3);
    assert.equal(runnerRow.pace.samples[1].minutesSincePrevious, 12);
    assert.equal(runnerRow.pace.projection.basisType, "latest_day");
    assert.equal(runnerRow.pace.projection.basis.date, "2026-05-25");
    assert.equal(runnerRow.pace.projection.basis.meritPerHour, 24000);
    assert.ok(runnerRow.pace.projection.projectedFinalMerit > 7000);
    assert.equal(battleFestivalSnapshot.battleFestival.meritSummary.highestMerit, 999999);
    assert.equal(battleFestivalSnapshot.battleFestival.meritSummary.topPlayerName, "\u5358\u767a\u738b");
    assert.equal(battleFestivalSnapshot.battleFestival.meritSummary.meritPlayerCount, 3);
    assert.equal(battleFestivalSnapshot.battleFestival.meritSummary.meritSampleCount, 6);
    assert.equal(battleFestivalSnapshot.battleFestival.meritSummary.observedMatchCount, 6);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshBuildsBattleFestivalSnapshotWithoutCampField() {
  const root = await mkdtemp(join(tmpdir(), "battle-festival-no-camp-refresh-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot, {
      includeBattleFestivalMatches: true,
      includeBattleFestivalCamp: false,
      battleFestivalUploadScope: {
        upload: {
          id: 76,
          package_id: "pkg-battle-no-camp",
          match_count: 2,
          imported_match_count: 2,
          date_from: "2026-05-24",
          date_to: "2026-05-24",
          created_at: "2026-05-24T18:00:00Z"
        },
        package: {
          package_id: "pkg-battle-no-camp",
          mode_scope: "battle_festival",
          festival_date_from: "2026-05-24",
          festival_date_to: "2026-05-25"
        }
      }
    });
    const { battleFestival } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });
    const battleFestivalText = await readFile(join(root, "published", "battle-festival-snapshot.json"), "utf8");
    const battleFestivalSnapshot = JSON.parse(battleFestivalText);

    assert.equal(battleFestival.status, "completed");
    assert.equal(battleFestivalSnapshot.metadata.sourceKind, "battle_festival");
    assert.equal(battleFestivalSnapshot.metadata.sampleSize, 2);
    assert.equal(battleFestivalSnapshot.tierRows.length, 2);
    assert.deepEqual(battleFestivalSnapshot.battleFestival.campShare, []);
    assert.deepEqual(battleFestivalSnapshot.battleFestival.rowsByCamp, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testRefreshWritesManifestOnlyBattleFestivalSnapshot() {
  const root = await mkdtemp(join(tmpdir(), "battle-festival-empty-refresh-"));
  const legacyRoot = join(root, "legacy-service");
  const outputPath = join(root, "published", "leaderboard-snapshot.json");

  try {
    await createLegacyFixture(legacyRoot, {
      battleFestivalUploadScope: {
        upload: {
          id: 74,
          package_id: "pkg-battle-empty",
          mode_scope: "tier_list",
          festival_date_from: "",
          festival_date_to: "",
          match_count: 0,
          imported_match_count: 0,
          created_at: "2026-06-14T01:06:00Z"
        },
        package: {
          package_id: "pkg-battle-empty",
          mode_scope: "battle_festival",
          festival_date_from: "2026-06-11",
          festival_date_to: "2026-06-13"
        }
      }
    });
    const { battleFestival } = await refreshLeaderboardSnapshot({ legacyRoot, outputPath, logDiagnostics: false });
    const battleFestivalText = await readFile(join(root, "published", "battle-festival-snapshot.json"), "utf8");
    const battleFestivalSnapshot = JSON.parse(battleFestivalText);

    assert.equal(battleFestival.status, "completed");
    assert.equal(battleFestival.sourceRunId, 0);
    assert.equal(battleFestivalSnapshot.metadata.sourceKind, "battle_festival");
    assert.equal(battleFestivalSnapshot.metadata.sourceUploadId, 74);
    assert.equal(battleFestivalSnapshot.metadata.sourcePackageId, "pkg-battle-empty");
    assert.equal(battleFestivalSnapshot.metadata.sourceImportedMatchCount, 0);
    assert.equal(battleFestivalSnapshot.metadata.sourceMatchCount, 0);
    assert.equal(battleFestivalSnapshot.metadata.sourceUploadCreatedAt, "2026-06-14T01:06:00Z");
    assert.equal(battleFestivalSnapshot.metadata.periodSourceUploadId, 74);
    assert.equal(battleFestivalSnapshot.metadata.periodSourcePackageId, "pkg-battle-empty");
    assert.equal(battleFestivalSnapshot.metadata.periodStatus, "official");
    assert.equal(battleFestivalSnapshot.metadata.festivalPeriodSource, "official");
    assert.equal(battleFestivalSnapshot.metadata.dateFrom, "2026-06-11");
    assert.equal(battleFestivalSnapshot.metadata.dateTo, "2026-06-13");
    assert.equal(battleFestivalSnapshot.metadata.sampleSize, 0);
    assert.equal(battleFestivalSnapshot.tierRows.length, 0);
    assert.deepEqual(battleFestivalSnapshot.battleFestival.campShare, []);
    assert.deepEqual(battleFestivalSnapshot.battleFestival.rowsByCamp, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

await testRefreshWritesAtomicSnapshot();
await testRefreshRejectsMissingDeclaredFormalRowsButAllowsDeclaredZeroRows();
await testReleaseDayKeepsEmptyLeaderboardSeparateFromHistory();
await testRefreshAllowsDeclaredRowsWithoutDisplayableRows();
await testRefreshSeparatesDistinctSameNameCards();
await testRefreshWritesCurrentVersionManifestByDefault();
await testRefreshWritesAllVersionedArtifactsWhenEnabled();
await testRefreshCliPrintsVersionManifest();
await testRefreshWritesBattleFestivalSnapshot();
await testRefreshBuildsBattleFestivalSnapshotFromMatches();
await testRefreshBuildsCannaeFestivalWithOnlyCurrentPeriodMatches();
await testRefreshBuildsSuikodenUnifiedFestivalWithElevenCostDecks();
await testRefreshSkipsSingleDayBattleFestivalWithoutOfficialPeriod();
await testRefreshSkipsMultiDayBattleFestivalWithoutOfficialSource();
await testRefreshUsesEarlierOfficialPeriodForLatestSingleDayBattleFestivalUpload();
await testRefreshBuildsBattleFestivalMeritRows();
await testRefreshBuildsBattleFestivalSnapshotWithoutCampField();
await testRefreshWritesManifestOnlyBattleFestivalSnapshot();

console.log("leaderboard snapshot refresh tests passed");
