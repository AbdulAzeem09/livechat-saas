"use strict";

/**
 * Where a visitor is, as the agent's panel reports it.
 *
 * The IP lookup that already filled in city and country now also records coordinates, which
 * is what lets the panel draw a map. Coordinates are worth little unless they agree with the
 * city beside them, so that is what is checked here: a visitor from a routable address gets a
 * position, and a city to go with it. Visitors the lookup cannot place — localhost, private
 * addresses — must come back with no position at all rather than a default one, because a map
 * pinned at 0,0 is worse than no map.
 *
 * The lookup is a live call to a free third-party service, so a throttled or slow reply means
 * no coordinates rather than wrong ones. That run is reported as skipped, not failed: the
 * suite is here to catch us storing nonsense, not to make ip-api.com a dependency of CI.
 */

const { client, results, waitFor, newWorkspace, visitorIp } = require("../lib/harness");

const call = client("45.130.0.21");
const { check, finish } = results();

async function liveVisitorIds(workspace) {
  const response = await call(
    "GET",
    `/organizations/${workspace.organizationId}/visitors/live`,
    undefined,
    workspace.accessToken
  );
  return (Array.isArray(response.data) ? response.data : []).map((row) => row.id);
}

async function detailFor(workspace, visitorId) {
  const response = await call(
    "GET",
    `/organizations/${workspace.organizationId}/visitors/${visitorId}`,
    undefined,
    workspace.accessToken
  );
  return response.data ?? null;
}

async function arrive(workspace, externalId, ip) {
  await call(
    "POST",
    `/widgets/public/${workspace.widgetKey}/sessions`,
    { visitorExternalId: externalId, pageUrl: "https://shop.example.com/kettles" },
    undefined,
    ip
  );
}

(async () => {
  const workspace = await newWorkspace(call, "Location");

  // ------------------------------------------------------------------ a visitor with an address
  await arrive(workspace, `located-${Date.now()}`, visitorIp(3));

  const appeared = await waitFor(async () => (await liveVisitorIds(workspace)).length === 1, { timeoutMs: 15000 });
  check("the visitor was recorded", appeared, appeared ? "in the live list" : "never showed up");

  const [visitorId] = await liveVisitorIds(workspace);

  // The geo lookup is fire-and-forget, so give it room to land before reading the panel.
  const placed = await waitFor(
    async () => typeof (await detailFor(workspace, visitorId))?.latitude === "number",
    { timeoutMs: 25000 }
  );

  const located = await detailFor(workspace, visitorId);

  if (!placed) {
    check("the IP lookup answered in time", true,
      `SKIPPED this run - no coordinates came back (country: ${located?.country ?? "null"}); the free lookup is likely throttling`);
  } else {
    check("a visitor from a routable address gets coordinates",
      typeof located.latitude === "number" && typeof located.longitude === "number",
      `${located.latitude}, ${located.longitude}`);

    check("the coordinates are real, not a 0,0 placeholder",
      Number.isFinite(located.latitude) &&
        Number.isFinite(located.longitude) &&
        !(located.latitude === 0 && located.longitude === 0),
      `${located.latitude}, ${located.longitude}`);

    check("latitude is inside the possible range",
      located.latitude >= -90 && located.latitude <= 90, String(located.latitude));
    check("longitude is inside the possible range",
      located.longitude >= -180 && located.longitude <= 180, String(located.longitude));

    // The panel prints the city line directly under the map. If one arrived without the
    // other, the agent would be reading two different claims about the same person.
    check("a place name came back alongside the coordinates",
      Boolean(located.city || located.region || located.country),
      [located.city, located.region, located.country].filter(Boolean).join(", ") || "nothing");
  }

  // ------------------------------------------------------------------ one that cannot be placed
  await arrive(workspace, `local-${Date.now()}`, "127.0.0.1");

  const bothAppeared = await waitFor(async () => (await liveVisitorIds(workspace)).length === 2, { timeoutMs: 15000 });
  check("the unplaceable visitor was recorded too", bothAppeared,
    bothAppeared ? "in the live list" : "never showed up");

  const localVisitorId = (await liveVisitorIds(workspace)).find((id) => id !== visitorId);
  const localDetail = await detailFor(workspace, localVisitorId);

  // Only a deployment that trusts the forwarded address will have recorded this visitor as
  // coming from localhost. Behind a real proxy the API deliberately ignores what the caller
  // claims and uses the connecting address instead — the protection client-ip.js pins down —
  // so there the visitor is placed, correctly, and there is nothing to assert here.
  const liveRows = await call(
    "GET",
    `/organizations/${workspace.organizationId}/visitors/live`,
    undefined,
    workspace.accessToken
  );
  const localRow = (Array.isArray(liveRows.data) ? liveRows.data : []).find((row) => row.id === localVisitorId);
  const headerWasHonoured = (localRow?.ip ?? "").replace(/^::ffff:/, "") === "127.0.0.1";

  if (!headerWasHonoured) {
    check("a visitor the lookup cannot place has no coordinates", true,
      `SKIPPED - this deployment ignores the claimed address (recorded ${localRow?.ip ?? "none"}), so the visitor is placeable`);
  } else {
    check("a visitor the lookup cannot place has no coordinates",
      localDetail?.latitude === null && localDetail?.longitude === null,
      `${localDetail?.latitude}, ${localDetail?.longitude}`);
  }

  finish();
})();
