/* Shared data layer, loaded by both the background page and the sidebar.
 *
 * storage.local (was storage.sync until 0.4: too small for big Arc imports;
 * old sync data is copied over once and left in place as a backup)
 *   favorites        [{id, url, title, icon}]          favorites of spaces without a container
 *   favorites@<cookieStoreId>                          favorites of spaces in that container
 *                    (like Arc profiles: spaces sharing a container share favorites)
 *   spaces           [{id, name, icon, color, container}]
 *   pins:<spaceId>   [{id, url, title, icon, parent?} | {id, type: "folder", name, open, parent?}]
 *                    pinned items + folders of one space, flat and ordered; an item's
 *                    `parent` is the id of the folder it's in
 *   Lists over the 8KB per-key quota continue in "<key>#1", "<key>#2", ...
 * storage.local
 *   faviconCache     {itemId: url}
 * storage.session
 *   undo / redo      [{ at, label, tabs, quiet, close?, snap: { lists, tabs } }]
 *                    what the lists and tabs looked like before each action
 * session values (survive restarts)
 *   tab    arcfoxFav    id of the favorite / pinned item the tab belongs to
 *   tab    arcfoxSpace  space the tab lives in
 *   window arcfoxSpace  active space of the window
 *   window arcfoxLast   {spaceId: tabId} last active tab per space
 */
"use strict";

// eslint-disable-next-line no-unused-vars
const ArcFox = (() => {
  const FAV_KEY = "favorites";
  const SPACES_KEY = "spaces";
  const PIN_PREFIX = "pins:";
  const ICON_KEY = "faviconCache";
  const BADGES_KEY = "tabBadges"; // storage.session: { [extensionId]: [{ tabId, label, title, color }] }
  const BADGE_PROVIDERS_KEY = "badgeProviders"; // storage.local: extensions that have set badges or menu items
  const TAB_MENU_KEY = "tabMenus"; // storage.session: { [extensionId]: [{ id, title, tabIds, exceptTabIds }] }
  const STATUS_KEY = "tabStatus"; // storage.session: { [extensionId]: [{ tabId, text, busy, at }] }
  const VISITS_KEY = "visitsByContainer"; // storage.local: { [url]: { s: [cookieStoreId], t: lastVisit } }
  const OWN_CONTAINERS_KEY = "arcContainers"; // storage.local: cookieStoreIds of containers Arc created
  // Firefox's own four containers (Personal, Work, Banking, Shopping). They
  // keep userContextId 1-4 for good -- the counter only ever goes up -- so no
  // container Arc made can land on one of these ids, and none of them is ever
  // Arc's to delete, whatever icon it carries.
  const FIREFOX_CONTAINERS = new Set([1, 2, 3, 4].map((n) => `firefox-container-${n}`));
  const MAX_VISITS = 4000;
  const ITEM_VALUE = "arcfoxFav"; // name kept so bindings from 0.1.x survive
  const SPACE_VALUE = "arcfoxSpace";
  const LAST_VALUE = "arcfoxLast";

  // Firefox container colors, reused for spaces so a space matches its container.
  const COLORS = {
    blue: "#37adff",
    turquoise: "#00c79a",
    green: "#51cd00",
    yellow: "#ffcb00",
    orange: "#ff9f00",
    red: "#ff613d",
    pink: "#ff4bda",
    purple: "#af51f5",
  };

  const DEFAULT_SPACE = { id: "default", name: "Personal", icon: "", color: "purple", container: null };

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const isFavoritable = (url) => /^https?:\/\//i.test(url || "");
  /** Firefox's blank new tab, before Arc swaps it for the command bar. */
  const isFirefoxNewTab = (url) =>
    url === "about:newtab" || url === "about:home" || /^moz-extension:\/\/[^/]+\/newtab\//.test(url || "");

  // Firefox's new-tab pages, plus Arc's own (new-tab page, full-page command bar).
  const isNewTabUrl = (url) =>
    url === "about:newtab" || url === "about:home" || /^moz-extension:\/\/[^/]+\/(newtab|palette)\//.test(url || "");
  // Only short http(s) favicon URLs go to sync storage (8KB per-item quota).
  const syncableIcon = (url) => (url && /^https?:/i.test(url) && url.length < 512 ? url : "");
  const pinKey = (spaceId) => PIN_PREFIX + spaceId;
  /** Favorites list of a space: per container, like Arc's per-profile favorites. */
  const favKey = (space) => (space?.container ? `${FAV_KEY}@${space.container}` : FAV_KEY);
  // Firefox's cookie store for a space: its container, or the normal one.
  const DEFAULT_STORE = "firefox-default";
  const storeOf = (space) => space?.container || DEFAULT_STORE;
  const isFavKey = (key) => key === FAV_KEY || key.startsWith(`${FAV_KEY}@`);
  const spaceOfKey = (key) => (key.startsWith(PIN_PREFIX) ? key.slice(PIN_PREFIX.length) : null);

  const isFolder = (item) => item?.type === "folder";

  function insertBefore(list, item, beforeId) {
    const at = beforeId ? list.findIndex((i) => i.id === beforeId) : -1;
    if (at >= 0) list.splice(at, 0, item);
    else list.push(item);
  }

  /** Insert before `beforeId`, else at the end of folder `parent`, else at the end. */
  function insertInto(list, item, beforeId, parent) {
    if (beforeId || !parent) return insertBefore(list, item, beforeId);
    let at = -1;
    list.forEach((x, i) => {
      if (x.id === parent || x.parent === parent) at = i;
    });
    list.splice(at + 1, 0, item);
  }

  function notify() {
    browser.runtime.sendMessage({ type: "arcfox:changed" }).catch(() => {});
  }

  /* ---------- Storage ---------- */

  const DATA = browser.storage.local;
  // Lists are split across numbered keys (a leftover from storage.sync's 8KB
  // per-key limit; harmless in local storage and keeps the format stable).
  const CHUNK_BYTES = 7000;

  function readList(all, key) {
    const list = Array.isArray(all[key]) ? [...all[key]] : [];
    for (let i = 1; Array.isArray(all[`${key}#${i}`]); i++) list.push(...all[`${key}#${i}`]);
    return list;
  }

  /** Write lists ({key: list}) in chunks and drop chunks no longer needed. */
  async function writeLists(entries) {
    stateCache = null;
    const existing = Object.keys(await DATA.get(null));
    const set = {};
    const remove = [];
    for (const [key, list] of Object.entries(entries)) {
      const chunks = [[]];
      let size = 2;
      for (const item of list) {
        const n = JSON.stringify(item).length + 1;
        if (size + n > CHUNK_BYTES && chunks.at(-1).length) {
          chunks.push([]);
          size = 2;
        }
        chunks.at(-1).push(item);
        size += n;
      }
      chunks.forEach((chunk, i) => (set[i ? `${key}#${i}` : key] = chunk));
      for (const k of existing) {
        const n = k.startsWith(`${key}#`) ? Number(k.slice(key.length + 1)) : 0;
        if (n >= chunks.length) remove.push(k);
      }
    }
    await DATA.set(set);
    if (remove.length) await DATA.remove(remove);
  }

  const writeList = (key, list) => writeLists({ [key]: list });

  // Reading every key and rebuilding the state is the sidebar's hot path (it
  // refreshes on each tab event), so keep the last result until something
  // changes. storage.onChanged fires in this context too, including for our
  // own writes.
  let stateCache = null;
  let iconCache = null;
  let visitCache = null;

  browser.storage.onChanged?.addListener?.((changes, area) => {
    if (area !== "local") return;
    for (const key of Object.keys(changes)) {
      if (key === ICON_KEY) iconCache = null;
      if (key === VISITS_KEY) visitCache = null;
      else if (key === SPACES_KEY || key.startsWith(FAV_KEY) || key.startsWith(PIN_PREFIX)) stateCache = null;
    }
  });

  async function getState() {
    if (stateCache) return stateCache;
    let all = await DATA.get(null);
    if (!(SPACES_KEY in all)) {
      // One-time move from storage.sync (Arc before 0.4).
      const old = await browser.storage.sync.get(null).catch(() => ({}));
      const keep = Object.fromEntries(
        Object.entries(old).filter(([k]) => k === SPACES_KEY || k.startsWith(FAV_KEY) || k.startsWith(PIN_PREFIX))
      );
      if (keep[SPACES_KEY]) {
        await DATA.set(keep);
        all = await DATA.get(null);
      }
    }
    let spaces = Array.isArray(all[SPACES_KEY]) && all[SPACES_KEY].length ? all[SPACES_KEY] : null;
    if (!spaces) {
      // Fixed id, so concurrent first runs (background + sidebar) agree.
      spaces = [{ ...DEFAULT_SPACE }];
      stateCache = null;
    await DATA.set({ [SPACES_KEY]: spaces });
    }
    const pins = new Map(spaces.map((s) => [s.id, readList(all, pinKey(s.id))]));
    const favLists = new Map([[FAV_KEY, readList(all, FAV_KEY)]]);
    for (const key of Object.keys(all)) {
      if (key.startsWith(`${FAV_KEY}@`) && !key.includes("#")) favLists.set(key, readList(all, key));
    }
    // `favorites`: every favorite in every list (for "is this a favorite?" checks).
    const favorites = [...favLists.values()].flat();
    stateCache = { favorites, favLists, spaces, pins };
    return stateCache;
  }

  function listFor(state, key) {
    if (isFavKey(key)) return state.favLists?.get(key) || (key === FAV_KEY ? state.favorites : []);
    return state.pins.get(spaceOfKey(key)) || [];
  }

  function findItem(state, itemId) {
    for (const [key, list] of state.favLists || [[FAV_KEY, state.favorites]]) {
      const fav = list.find((f) => f.id === itemId);
      if (fav) return { key, spaceId: null, list, item: fav };
    }
    for (const [spaceId, list] of state.pins) {
      const item = list.find((i) => i.id === itemId);
      if (item) return { key: pinKey(spaceId), spaceId, list, item };
    }
    return null;
  }

  const allItemIds = (state) =>
    new Set([...state.favorites, ...[...state.pins.values()].flat()].map((i) => i.id));

  async function getIconCache() {
    if (iconCache) return iconCache;
    const { [ICON_KEY]: cache } = await browser.storage.local.get(ICON_KEY);
    iconCache = cache && typeof cache === "object" ? cache : {};
    return iconCache;
  }

  async function cacheIcon(itemId, url) {
    if (!url || !/^(https?:|data:image\/)/i.test(url)) return;
    const cache = await getIconCache();
    if (cache[itemId] === url) return;
    cache[itemId] = url;
    iconCache = null;
    await browser.storage.local.set({ [ICON_KEY]: cache });
  }

  async function dropIcon(itemId) {
    const cache = await getIconCache();
    if (!(itemId in cache)) return;
    delete cache[itemId];
    iconCache = null;
    await browser.storage.local.set({ [ICON_KEY]: cache });
  }

  /* ---------- Session values ---------- */

  // Every sessions.getTabValue is a round trip to the parent process, and a
  // scan asks for two per tab: with a few hundred tabs that is by far the
  // slowest thing the sidebar does, and it scans on most tab events. The
  // values only change when Arc writes one, so remember what was read. Only
  // answers are kept — a tab with no space yet is given one a moment later,
  // and that must not be cached as "none".
  const tabValues = new Map(); // `${tabId}:${key}` -> value

  async function tabValue(tabId, key) {
    const cacheId = `${tabId}:${key}`;
    if (tabValues.has(cacheId)) return tabValues.get(cacheId);
    let value;
    try {
      value = await browser.sessions.getTabValue(tabId, key);
    } catch {
      return undefined; // tab already gone
    }
    if (value !== undefined && value !== null) tabValues.set(cacheId, value);
    return value;
  }

  /** Record a value this context just wrote, and tell the others to re-read. */
  function noteTabValue(tabId, key, value) {
    const cacheId = `${tabId}:${key}`;
    if (value === undefined || value === null) tabValues.delete(cacheId);
    else tabValues.set(cacheId, value);
    // Arc runs in several contexts (background, each sidebar); each caches on
    // its own, so a write has to reach the rest. Senders don't get their own
    // message, and nobody listening is fine.
    browser.runtime.sendMessage({ type: "arcsidebar:tab-value", tabId, key }).catch(() => {});
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "arcsidebar:tab-value") tabValues.delete(`${msg.tabId}:${msg.key}`);
  });

  browser.tabs.onRemoved.addListener((tabId) => {
    tabValues.delete(`${tabId}:${ITEM_VALUE}`);
    tabValues.delete(`${tabId}:${SPACE_VALUE}`);
  });

  async function windowValue(windowId, key) {
    try {
      return await browser.sessions.getWindowValue(windowId, key);
    } catch {
      return undefined;
    }
  }

  const getTabItem = (tabId) => tabValue(tabId, ITEM_VALUE);
  const getTabSpace = (tabId) => tabValue(tabId, SPACE_VALUE);
  // A tab can be gone by the time it is marked (closed by hand, or taken for
  // something else), and that is no reason to fail whatever opened it.
  const setTabItem = async (tabId, itemId) => {
    try {
      await browser.sessions.setTabValue(tabId, ITEM_VALUE, itemId);
      noteTabValue(tabId, ITEM_VALUE, itemId);
    } catch {
      // tab already gone
    }
  };
  const setTabSpace = async (tabId, spaceId) => {
    try {
      await browser.sessions.setTabValue(tabId, SPACE_VALUE, spaceId);
      noteTabValue(tabId, SPACE_VALUE, spaceId);
    } catch {
      // tab already gone
    }
  };

  async function clearTabItem(tabId) {
    try {
      await browser.sessions.removeTabValue(tabId, ITEM_VALUE);
      noteTabValue(tabId, ITEM_VALUE, null);
    } catch {
      // tab already gone
    }
  }

  async function clearTabSpace(tabId) {
    try {
      await browser.sessions.removeTabValue(tabId, SPACE_VALUE);
      noteTabValue(tabId, SPACE_VALUE, null);
    } catch {
      // tab already gone
    }
  }

  const favIdSet = (state) => new Set(state.favorites.map((f) => f.id));

  /**
   * How a tab's binding is keyed. A pinned item belongs to one space, so its
   * id is enough; a favorite belongs to a container and shows in every space
   * that uses it, so it owns a tab per space — otherwise the same page could
   * only ever be open in one of them. A favorite tab from before this (or one
   * Arc never tagged) keys on the empty space and is adopted on the next open.
   */
  function bindKey(itemId, spaceId, favIds) {
    return favIds.has(itemId) ? `${itemId}@${spaceId || ""}` : itemId;
  }

  /**
   * Read item bindings and spaces for the given tabs.
   * Duplicated tabs inherit session values: the oldest binding wins, the rest
   * are released. Bindings to deleted items are released too.
   */
  async function scanTabs(tabs, state) {
    const known = allItemIds(state);
    const favIds = favIdSet(state);
    const metas = await Promise.all(
      tabs.map(async (t) => [t, ...(await Promise.all([getTabItem(t.id), getTabSpace(t.id)]))])
    );
    metas.sort((a, b) => a[0].id - b[0].id);
    const bound = new Map(); // bindKey() -> tab
    const tabItem = new Map(); // tabId -> itemId
    const tabSpace = new Map(); // tabId -> spaceId
    for (const [tab, itemId, spaceId] of metas) {
      if (spaceId) tabSpace.set(tab.id, spaceId);
      if (!itemId) continue;
      const key = bindKey(itemId, spaceId, favIds);
      if (!known.has(itemId) || bound.has(key)) {
        clearTabItem(tab.id);
        continue;
      }
      bound.set(key, tab);
      tabItem.set(tab.id, itemId);
    }
    return { bound, tabItem, tabSpace };
  }

  /**
   * The tab an item owns. `spaceId` is where the click came from: a favorite
   * keeps one tab per space, and asking from a space means that space's tab or
   * none — otherwise the click would take you to another space's tab, which is
   * the thing favorites-per-space exists to avoid. Without a space, any of the
   * item's tabs will do (it has at most one unless it is a favorite).
   */
  async function findBoundTab(state, itemId, spaceId = null) {
    const { bound } = await scanTabs(await browser.tabs.query({}), state);
    if (!favIdSet(state).has(itemId)) return bound.get(itemId) || null;
    if (spaceId) return bound.get(`${itemId}@${spaceId}`) || bound.get(`${itemId}@`) || null;
    for (const [key, tab] of bound) if (key.startsWith(`${itemId}@`)) return tab;
    return null;
  }

  /** Every tab bound to `itemId`: one, or one per space for a favorite. */
  async function findBoundTabs(state, itemId) {
    const { bound } = await scanTabs(await browser.tabs.query({}), state);
    const out = [];
    for (const [key, tab] of bound) if (key === itemId || key.startsWith(`${itemId}@`)) out.push(tab);
    return out;
  }

  /* ---------- Spaces & windows ---------- */

  async function getWindowSpace(windowId, state) {
    const id = await windowValue(windowId, SPACE_VALUE);
    return state.spaces.some((s) => s.id === id) ? id : state.spaces[0].id;
  }

  async function rememberActive(windowId, spaceId, tabId) {
    const last = (await windowValue(windowId, LAST_VALUE)) || {};
    if (last[spaceId] === tabId) return;
    last[spaceId] = tabId;
    await browser.sessions.setWindowValue(windowId, LAST_VALUE, last);
  }

  /**
   * Where a new tab goes in a space: above that space's other tabs (Arc puts
   * new tabs at the top), after any natively pinned ones.
   */
  async function topIndexOfSpace(windowId, spaceId, { ignoreTabId = null } = {}) {
    const tabs = (await browser.tabs.query({ windowId })).filter((t) => t.id !== ignoreTabId);
    const pinned = tabs.filter((t) => t.pinned).length;
    const state = await getState();
    const { tabItem, tabSpace } = await scanTabs(tabs, state);
    const favIds = new Set(state.favorites.map((f) => f.id));
    const mine = tabs.filter(
      (t) => !t.pinned && !favIds.has(tabItem.get(t.id)) && (tabSpace.get(t.id) ?? spaceId) === spaceId
    );
    return mine.length ? Math.max(pinned, Math.min(...mine.map((t) => t.index))) : pinned;
  }

  async function createTabInSpace(windowId, space, { url, active = true, index } = {}) {
    const opts = { windowId, active };
    if (url) opts.url = url;
    if (index !== undefined) opts.index = index;
    if (space.container) opts.cookieStoreId = space.container;
    let tab;
    try {
      tab = await browser.tabs.create(opts);
    } catch (err) {
      if (!opts.cookieStoreId) throw err;
      delete opts.cookieStoreId; // container was deleted
      tab = await browser.tabs.create(opts);
    }
    await setTabSpace(tab.id, space.id);
    return tab;
  }

  /** Split a window's tabs into the ones visible in `spaceId` and the rest. */
  async function computeVisibility(windowId, state, spaceId) {
    const tabs = await browser.tabs.query({ windowId });
    const { tabSpace } = await scanTabs(tabs, state);
    const spaceIds = new Set(state.spaces.map((s) => s.id));
    const mine = []; // tabs of the space
    const show = [];
    const hide = [];
    // A favorite's tab belongs to the space it was opened in, like any other:
    // the same favorite can have one in each space that shows it.
    for (const t of tabs) {
      const s = tabSpace.get(t.id);
      if (!s || !spaceIds.has(s) || s === spaceId) {
        mine.push(t);
        show.push(t.id);
      } else {
        hide.push(t.id);
      }
    }
    return { tabs, mine, show, hide };
  }

  async function switchSpace(windowId, spaceId) {
    const state = await getState();
    const space = state.spaces.find((s) => s.id === spaceId);
    if (!space) return;
    // Set first so the background's onActivated sees the new space.
    await browser.sessions.setWindowValue(windowId, SPACE_VALUE, spaceId);
    const { mine, show, hide } = await computeVisibility(windowId, state, spaceId);
    const last = (await windowValue(windowId, LAST_VALUE)) || {};
    let target =
      mine.find((t) => t.id === last[spaceId]) ||
      mine.slice().sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
    if (show.length) await browser.tabs.show(show);
    if (target) await browser.tabs.update(target.id, { active: true });
    else target = await createTabInSpace(windowId, space);
    const toHide = hide.filter((id) => id !== target.id);
    if (toHide.length) await browser.tabs.hide(toHide).catch(() => {});
    notify();
  }

  /** Re-apply hidden/shown state, following the active tab if it lives in another space. */
  async function syncVisibility(windowId) {
    const state = await getState();
    let spaceId = await getWindowSpace(windowId, state);
    const [active] = await browser.tabs.query({ windowId, active: true });
    if (active) {
      const s = await getTabSpace(active.id);
      if (s && s !== spaceId && state.spaces.some((x) => x.id === s)) {
        spaceId = s;
        await browser.sessions.setWindowValue(windowId, SPACE_VALUE, spaceId);
      }
    }
    const { show, hide } = await computeVisibility(windowId, state, spaceId);
    if (show.length) await browser.tabs.show(show);
    const toHide = hide.filter((id) => id !== active?.id);
    if (toHide.length) await browser.tabs.hide(toHide).catch(() => {});
    notify();
  }

  /**
   * Look at `tabId`, wherever it lives: a tab of another space brings its space
   * along (Arc's "switch to tab" crosses spaces), a tab of another window
   * brings that window forward.
   */
  async function focusTab(tabId, fromWindowId = null) {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab) return;
    const state = await getState();
    const spaceId = await getTabSpace(tabId);
    if (
      state.spaces.some((s) => s.id === spaceId) &&
      spaceId !== (await getWindowSpace(tab.windowId, state))
    ) {
      // The switch lands on the space's last tab, so say which that is now.
      await rememberActive(tab.windowId, spaceId, tabId);
      await switchSpace(tab.windowId, spaceId);
    }
    await browser.tabs.update(tabId, { active: true }).catch(() => {});
    if (tab.windowId !== fromWindowId) {
      await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
  }

  /**
   * What a space's own container is called: the space's name behind its icon,
   * the way the sidebar writes it ("💻 Work"). Firefox has no icon of its own to
   * show in the container menus, so the emoji is part of the name there.
   */
  function containerName(space) {
    const name = (space?.name || "").trim() || "Space";
    const icon = (space?.icon || "").trim();
    return icon ? `${icon} ${name}` : name;
  }

  /**
   * Whether `space` is the only space using its container. Spaces imported
   * from one Arc profile share a container (they share logins, the way Arc's
   * spaces do inside a profile), and a shared container belongs to no single
   * space: naming it after one of them would rename it again behind the
   * other's back, so Firefox's container menus would read "Personal" while
   * you are in Work.
   */
  function ownsContainer(space, spaces) {
    if (!space?.container || !space.ownContainer) return false;
    return spaces.filter((s) => s.container === space.container).length < 2;
  }

  /**
   * Give the space's container the space's name, icon and color, so Firefox's
   * "Open in container" menus and the tab stripe read the same as Arc's
   * footer. Only a container Arc made for this space alone (see ownsContainer)
   * is touched: a container the user keeps for their own reasons, or one two
   * spaces share, isn't Arc's to rename.
   */
  async function syncContainer(space) {
    if (!ownsContainer(space, (await getState()).spaces)) return;
    const identity = await browser.contextualIdentities.get(space.container).catch(() => null);
    if (!identity) return;
    const color = COLORS[space.color] ? space.color : identity.color; // same palette as Firefox's
    const name = containerName(space);
    if (identity.name === name && identity.color === color) return;
    await browser.contextualIdentities.update(space.container, { name, color }).catch(() => {});
  }

  /**
   * A space's favorites are stored under its container, so spaces sharing one
   * share favorites (Arc does the same per profile). Changing a space's
   * container would leave its favorites behind in the old container's list,
   * where nothing shows them any more -- carry them over instead. Unless
   * another space still reads that list: then they are its favorites too, and
   * they stay.
   */
  async function moveFavorites(before, after, spaces) {
    const from = favKey(before);
    const to = favKey(after);
    if (!before || from === to) return;
    if (spaces.some((s) => s.id !== after.id && favKey(s) === from)) return;
    const state = await getState();
    const mine = listFor(state, from);
    if (!mine.length) return;
    const target = [...listFor(state, to)];
    const seen = new Set(target.map((i) => i.url));
    target.push(...mine.filter((i) => !seen.has(i.url)));
    await writeLists({ [from]: [], [to]: target });
    stateCache = null;
    if (from !== FAV_KEY) await DATA.remove(from);
  }

  async function saveSpace(space) {
    const state = await getState();
    const spaces = state.spaces.slice();
    const at = space.id ? spaces.findIndex((s) => s.id === space.id) : -1;
    const before = at >= 0 ? spaces[at] : null;
    let saved;
    if (at >= 0) spaces[at] = saved = { ...spaces[at], ...space };
    else spaces.push((saved = { ...space, id: uid() }));
    stateCache = null;
    await DATA.set({ [SPACES_KEY]: spaces });
    await moveFavorites(before, saved, spaces);
    await syncContainer(saved);
    notify();
    return saved;
  }

  /**
   * Spaces imported before Arc tracked which containers are its own: a
   * container Arc made carries the fingerprint icon, and is only reachable
   * here because a space points at it.
   */
  async function adoptArcContainers() {
    const state = await getState();
    const spaces = state.spaces.slice();
    let changed = false;
    for (const [i, space] of spaces.entries()) {
      if (!space.container || space.ownContainer !== undefined) continue;
      const identity = await browser.contextualIdentities.get(space.container).catch(() => null);
      spaces[i] = { ...space, ownContainer: identity?.icon === "fingerprint" };
      changed = true;
    }
    if (changed) {
      stateCache = null;
      await DATA.set({ [SPACES_KEY]: spaces });
    }
    // Every own container, not only the adopted ones: this is also where a
    // container made before Arc put the space's icon in the name catches up.
    for (const space of spaces) await syncContainer(space);
    if (changed) notify();
    // Write down the containers Arc is holding, so one left behind by a
    // deleted space is still recognisable as Arc's later (see unusedContainers).
    for (const space of spaces) if (space.ownContainer && space.container) await rememberContainer(space.container);
  }

  /** Note that Arc created this container, for unusedContainers to find later. */
  async function rememberContainer(cookieStoreId) {
    if (!cookieStoreId) return;
    const known = (await DATA.get(OWN_CONTAINERS_KEY))[OWN_CONTAINERS_KEY] || [];
    if (!known.includes(cookieStoreId)) await DATA.set({ [OWN_CONTAINERS_KEY]: [...known, cookieStoreId] });
  }

  /**
   * Containers Arc made that no space points at any more: a space was deleted,
   * or moved to another container. Firefox keeps them either way -- Arc never
   * deletes a container by itself, because the logins inside one are not its
   * to throw away -- so the space editor offers them for cleanup.
   *
   * A container counts as Arc's if Arc wrote it down when it made it. Imports
   * from before 0.7.5 left no such note, so Arc's fingerprint icon counts too;
   * Firefox's own four never do, and neither does anything a space still uses.
   */
  async function unusedContainers() {
    const identities = await browser.contextualIdentities.query({}).catch(() => null);
    if (!identities) return [];
    const used = new Set((await getState()).spaces.map((s) => s.container).filter(Boolean));
    const known = new Set((await DATA.get(OWN_CONTAINERS_KEY))[OWN_CONTAINERS_KEY] || []);
    const out = [];
    for (const c of identities) {
      if (used.has(c.cookieStoreId) || FIREFOX_CONTAINERS.has(c.cookieStoreId)) continue;
      if (!known.has(c.cookieStoreId) && c.icon !== "fingerprint") continue;
      const tabs = await browser.tabs.query({ cookieStoreId: c.cookieStoreId }).catch(() => []);
      out.push({ ...c, tabs: tabs.length });
    }
    return out;
  }

  /**
   * Delete a container Arc made and nothing uses. Its cookies and logins go
   * with it, so only the editor's two-click confirmation calls this. Refuses
   * while a space points at the container, which would take that space's
   * logins with it.
   *
   * Firefox leaves tabs that were open in a removed container open, still
   * carrying its (now dead) cookieStoreId: they keep the session they had,
   * reload into a container Firefox no longer lists, and nothing can put them
   * back. Close them with it.
   */
  async function removeContainer(cookieStoreId) {
    const state = await getState();
    if (!cookieStoreId || state.spaces.some((s) => s.container === cookieStoreId)) return false;
    const stranded = await browser.tabs.query({ cookieStoreId }).catch(() => []);
    const gone = await browser.contextualIdentities.remove(cookieStoreId).catch(() => null);
    if (gone && stranded.length) await browser.tabs.remove(stranded.map((t) => t.id)).catch(() => {});
    const known = (await DATA.get(OWN_CONTAINERS_KEY))[OWN_CONTAINERS_KEY] || [];
    if (known.includes(cookieStoreId)) {
      await DATA.set({ [OWN_CONTAINERS_KEY]: known.filter((id) => id !== cookieStoreId) });
    }
    // Favorites are kept per container, so this list is unreachable without it.
    const favs = `${FAV_KEY}@${cookieStoreId}`;
    if (state.favLists.has(favs)) {
      await writeList(favs, []);
      stateCache = null;
      await DATA.remove(favs);
    }
    if (gone) notify();
    return !!gone;
  }

  async function moveSpace(spaceId, beforeSpaceId) {
    if (spaceId === beforeSpaceId) return;
    const state = await getState();
    const spaces = state.spaces.filter((s) => s.id !== spaceId);
    const space = state.spaces.find((s) => s.id === spaceId);
    if (!space) return;
    insertBefore(spaces, space, beforeSpaceId);
    stateCache = null;
    await DATA.set({ [SPACES_KEY]: spaces });
    notify();
  }

  /** Tabs (all windows) that live in a space, excluding favorites. */
  async function spaceTabs(spaceId) {
    const state = await getState();
    const tabs = await browser.tabs.query({});
    const { tabItem, tabSpace } = await scanTabs(tabs, state);
    const favIds = new Set(state.favorites.map((f) => f.id));
    return tabs.filter((t) => tabSpace.get(t.id) === spaceId && !favIds.has(tabItem.get(t.id)));
  }

  /** Delete a space and close its tabs. The last space cannot be deleted. */
  async function deleteSpace(spaceId) {
    const state = await getState();
    const rest = state.spaces.filter((s) => s.id !== spaceId);
    if (!rest.length || rest.length === state.spaces.length) return false;
    const gone = state.spaces.find((s) => s.id === spaceId);
    const doomed = (await spaceTabs(spaceId)).map((t) => t.id);
    // Favorite tabs of this space survive it (favorites belong to a container):
    // let go of the space so the next open takes them into the one you are in.
    const favIds = favIdSet(state);
    const orphans = (await browser.tabs.query({})).filter((t) => !doomed.includes(t.id));
    for (const t of orphans) {
      if ((await getTabSpace(t.id)) !== spaceId) continue;
      if (favIds.has(await getTabItem(t.id))) await clearTabSpace(t.id);
    }
    stateCache = null;
    await DATA.set({ [SPACES_KEY]: rest });
    await writeList(pinKey(spaceId), []);
    stateCache = null;
    await DATA.remove(pinKey(spaceId));
    // Its favorites too, once no space is left that reads them: a list left
    // behind in storage comes back the day a new space picks up the same
    // container, with favorites nobody remembers saving.
    const favs = favKey(gone);
    if (favs !== FAV_KEY && !rest.some((s) => favKey(s) === favs)) {
      await writeList(favs, []);
      stateCache = null;
      await DATA.remove(favs);
    }
    for (const win of await browser.windows.getAll({ windowTypes: ["normal"] })) {
      if ((await windowValue(win.id, SPACE_VALUE)) === spaceId) await switchSpace(win.id, rest[0].id);
    }
    if (doomed.length) {
      markClosing(doomed);
      await browser.tabs.remove(doomed);
    }
    notify();
    return true;
  }

  /* Tabs Arc closes itself. Closing the tab you're on normally sends you back
     to the one before it (background.js), but a tab Arc swaps or tidies away
     has already been replaced by the one Arc wants you on. */
  const closing = new Set();

  function markClosing(ids) {
    for (const id of [].concat(ids)) {
      closing.add(id);
      setTimeout(() => closing.delete(id), 5000);
    }
  }

  /** True once, for a tab Arc marked: the answer is consumed with the tab. */
  function takeClosing(id) {
    return closing.delete(id);
  }

  /** Move a tab to another space. Reopens it when the space uses a different container. */
  async function moveTabToSpace(tabId, spaceId) {
    const state = await getState();
    const space = state.spaces.find((s) => s.id === spaceId);
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!space || !tab) return;
    const itemId = await getTabItem(tabId);
    const found = itemId && findItem(state, itemId);
    await mark("Moved to space", { tabs: true });
    let moved = tabId;
    if (found) {
      if (isFavKey(found.key)) return; // favorites belong to a container, not a space
      await moveItem(itemId, pinKey(spaceId));
    } else if (
      !tab.incognito &&
      tab.cookieStoreId !== storeOf(space) &&
      (isFavoritable(tab.url) || isNewTabUrl(tab.url))
    ) {
      // A different container means the tab is reopened there -- including a
      // move into a space with no container, which would otherwise leave the
      // tab logged in as (and marked with) the container it came from.
      const replacement = await createTabInSpace(tab.windowId, space, {
        url: isFavoritable(tab.url) ? tab.url : undefined,
        active: false,
        index: tab.index + 1,
      });
      moved = replacement.id;
      await markReplaced(replacement.id);
      markClosing(tabId);
      await browser.tabs.remove(tabId);
    } else {
      await setTabSpace(tabId, spaceId);
    }
    // Follow the tab into its new space (Arc does the same).
    await rememberActive(tab.windowId, spaceId, moved);
    await switchSpace(tab.windowId, spaceId);
    await browser.tabs.update(moved, { active: true }).catch(() => {});
  }

  /** Give a freshly created tab a space; reopen new-tab pages in the space's container. */
  async function adoptTab(tabId) {
    if ((await getTabItem(tabId)) || (await getTabSpace(tabId))) return;
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab || tab.incognito) return; // private tabs belong to no space
    const state = await getState();
    let spaceId = tab.openerTabId !== undefined ? await getTabSpace(tab.openerTabId) : null;
    if (!state.spaces.some((s) => s.id === spaceId)) spaceId = await getWindowSpace(tab.windowId, state);
    const space = state.spaces.find((s) => s.id === spaceId);
    if (
      space.container &&
      tab.cookieStoreId !== space.container &&
      tab.openerTabId === undefined &&
      isNewTabUrl(tab.url)
    ) {
      await createTabInSpace(tab.windowId, space, { active: tab.active, index: tab.index });
      markClosing(tab.id);
      await browser.tabs.remove(tab.id);
      return;
    }
    await setTabSpace(tab.id, spaceId);
    notify();
  }

  /** Arc has no native pinned tabs: turn one into a pinned item of its space. */
  async function convertNativePin(tab) {
    await browser.tabs.update(tab.id, { pinned: false }).catch(() => {});
    const state = await getState();
    const itemId = await getTabItem(tab.id);
    if ((itemId && findItem(state, itemId)) || !isFavoritable(tab.url)) return;
    const spaceId = (await getTabSpace(tab.id)) || (await getWindowSpace(tab.windowId, state));
    await addItem(pinKey(spaceId), tab);
  }

  /**
   * Drop blank new-tab / command-bar pages from Firefox's recently closed list,
   * so Cmd/Ctrl+Shift+T and the Archive bring back real tabs.
   */
  async function forgetBlankClosedTabs() {
    const closed = await browser.sessions.getRecentlyClosed({ maxResults: 25 }).catch(() => []);
    for (const entry of closed) {
      if (!entry.tab || !isNewTabUrl(entry.tab.url)) continue;
      await browser.sessions.forgetClosedTab(entry.tab.windowId, entry.tab.sessionId).catch(() => {});
    }
  }

  /* ---------- Import (from Arc) ---------- */

  // Site icon until the tab has been opened once (then the real favicon is cached).
  const guessIcon = (url) => {
    try {
      return new URL("/favicon.ico", url).href;
    } catch {
      return "";
    }
  };

  /**
   * Add imported spaces, their pinned items/folders, and favorites in one write.
   * spaces: [{name, icon, color, container, ownContainer,
   *           pins: [{type: "tab", url, title} | {type: "folder", name, children: [tab]}]}]
   * favorites: [{url, title, container}] (container null = no container)
   * replace: drop the current spaces, pins and favorites first (re-importing).
   * If the current setup is still the untouched default (one empty space, no
   * favorites), the imported spaces replace it.
   */
  async function importSpaces({ spaces, favorites = [], replace = false }) {
    let state = await getState();
    if (replace && spaces.length) {
      const old = [...state.favLists.keys(), ...state.spaces.map((sp) => pinKey(sp.id))];
      await writeLists(Object.fromEntries(old.map((k) => [k, []])));
      stateCache = null;
      await DATA.remove(old);
      state = await getState();
    }
    const pristine =
      (replace && spaces.length) ||
      (state.spaces.length === 1 && !state.favorites.length && !(state.pins.get(state.spaces[0].id) || []).length);
    const item = (t, parent) => ({ id: uid(), url: t.url, title: t.title, icon: guessIcon(t.url), ...(parent ? { parent } : {}) });
    const newSpaces = [];
    const writes = {};
    let count = 0;
    for (const sp of spaces) {
      const id = uid();
      newSpaces.push({
        id,
        name: sp.name,
        icon: sp.icon || "",
        color: sp.color,
        container: sp.container || null,
        ownContainer: !!sp.ownContainer,
        // Which Arc profile it came from, so re-importing finds the container
        // made for that profile last time instead of adding another.
        ...(sp.arcProfile ? { arcProfile: sp.arcProfile } : {}),
      });
      const list = [];
      for (const x of sp.pins) {
        if (x.type === "tab") list.push(item(x));
        else {
          const folder = { id: uid(), type: "folder", name: x.name, open: false };
          list.push(folder, ...x.children.map((c) => item(c, folder.id)));
        }
      }
      count += list.filter((i) => !isFolder(i)).length;
      writes[pinKey(id)] = list;
    }
    let addedFavs = 0;
    for (const f of favorites) {
      const key = favKey({ container: f.container });
      writes[key] ??= [...listFor(state, key)];
      if (writes[key].some((x) => x.url === f.url)) continue;
      writes[key].push(item(f));
      addedFavs++;
    }
    await writeLists(writes);
    stateCache = null;
    await DATA.set({ [SPACES_KEY]: pristine && newSpaces.length ? newSpaces : [...state.spaces, ...newSpaces] });
    if (pristine && newSpaces.length) {
      stateCache = null;
      await DATA.remove(state.spaces.map((sp) => pinKey(sp.id)));
      // Open tabs from the replaced spaces move to the first imported one;
      // their pinned/favorite bindings are gone with the old lists.
      const oldIds = new Set(state.spaces.map((sp) => sp.id));
      for (const tab of await browser.tabs.query({})) {
        if (oldIds.has(await getTabSpace(tab.id))) await setTabSpace(tab.id, newSpaces[0].id);
      }
      for (const win of await browser.windows.getAll({ windowTypes: ["normal"] })) await switchSpace(win.id, newSpaces[0].id);
    }
    notify();
    return { spaces: newSpaces.length, pins: count, favorites: addedFavs, replacedDefault: pristine };
  }

  /* ---------- Favorites & pinned items ---------- */

  async function openItem(itemId, windowId) {
    const state = await getState();
    const found = findItem(state, itemId);
    if (!found || isFolder(found.item)) return null;
    // A favorite opens in the space you clicked it from; a pinned item in its own.
    const fav = isFavKey(found.key);
    const spaceId = fav ? await getWindowSpace(windowId, state) : found.spaceId;
    const tab = await findBoundTab(state, itemId, spaceId);
    if (tab) {
      // An older favorite tab carries no space: it joins the one it is opened from.
      if (fav && spaceId && !(await getTabSpace(tab.id))) await setTabSpace(tab.id, spaceId);
      await browser.tabs.update(tab.id, { active: true });
      if (tab.windowId !== windowId) await browser.windows.update(tab.windowId, { focused: true });
      return tab;
    }
    const space = spaceId && state.spaces.find((s) => s.id === spaceId);
    const container = found.key.startsWith(`${FAV_KEY}@`) ? found.key.slice(FAV_KEY.length + 1) : null;
    // Favorites belong to a container: open in the space only when it is that one.
    const inSpace = space && (!fav || (space.container || null) === container);
    let created;
    if (inSpace) {
      created = await createTabInSpace(windowId, space, { url: found.item.url });
    } else {
      created = await browser.tabs
        .create({ url: found.item.url, windowId, active: true, ...(container ? { cookieStoreId: container } : {}) })
        .catch(() => browser.tabs.create({ url: found.item.url, windowId, active: true })); // container gone
      if (spaceId) await setTabSpace(created.id, spaceId);
    }
    await setTabItem(created.id, itemId);
    notify();
    return created;
  }

  /** Turn a tab into a favorite (key = FAV_KEY) or pinned item (key = pinKey(space)). */
  async function addItem(key, tab, beforeId = null, { parent = null } = {}) {
    if (!tab || !isFavoritable(tab.url)) return null;
    const state = await getState();
    const existing = await getTabItem(tab.id);
    if (existing && findItem(state, existing)) {
      await moveItem(existing, key, beforeId, { parent });
      return findItem(state, existing).item;
    }
    await mark(isFavKey(key) ? "Added to Favorites" : "Pinned");
    const item = { id: uid(), url: tab.url, title: tab.title || tab.url, icon: syncableIcon(tab.favIconUrl) };
    if (parent && !isFavKey(key)) item.parent = parent;
    const list = listFor(state, key).slice();
    insertInto(list, item, beforeId, item.parent);
    await writeList(key, list);
    await setTabItem(tab.id, item.id);
    const spaceId = spaceOfKey(key);
    if (spaceId) await setTabSpace(tab.id, spaceId);
    await cacheIcon(item.id, tab.favIconUrl);
    notify();
    return item;
  }

  /**
   * Reorder an item, move it between favorites and a space's pinned list, or
   * in/out of a folder (`parent`: folder id, or null for top level).
   * Folders only live in pinned lists and don't nest.
   */
  async function moveItem(itemId, toKey, beforeId = null, { parent = null } = {}) {
    const state = await getState();
    const found = findItem(state, itemId);
    if (!found || itemId === beforeId) return;
    if (isFolder(found.item) && (isFavKey(toKey) || parent)) return;
    const same = found.key === toKey;
    await mark(
      same ? "Moved" : isFavKey(toKey) ? "Moved to Favorites" : isFavKey(found.key) ? "Pinned" : "Moved to space",
      { quiet: same }
    );
    const item = { ...found.item };
    if (parent && !isFavKey(toKey)) item.parent = parent;
    else delete item.parent;
    const from = found.list.filter((i) => i.id !== itemId);
    // A folder carries its items along when it moves to another space.
    const children = isFolder(item) && found.key !== toKey ? from.filter((i) => i.parent === itemId) : [];
    const fromRest = children.length ? from.filter((i) => i.parent !== itemId) : from;
    if (found.key === toKey) {
      insertInto(from, item, beforeId, item.parent);
      await writeList(toKey, from);
    } else {
      const to = listFor(state, toKey).slice();
      insertInto(to, item, beforeId, item.parent);
      to.splice(to.indexOf(item) + 1, 0, ...children);
      await writeLists({ [found.key]: fromRest, [toKey]: to });
      const spaceId = spaceOfKey(toKey);
      if (spaceId) {
        // A favorite can have a tab in several spaces; as a pinned item it has
        // one. The tab already in the target space stays, the rest let go.
        const tabs = await findBoundTabs(state, itemId);
        const keep = (await firstInSpace(tabs, spaceId)) || tabs[0];
        for (const tab of tabs) {
          if (tab === keep) await setTabSpace(tab.id, spaceId);
          else await clearTabItem(tab.id);
        }
      }
    }
    notify();
  }

  /** Remove an item. Its tabs (if open) stay open as regular tabs. */
  async function removeItem(itemId, spaceIdForTab = null) {
    const state = await getState();
    const found = findItem(state, itemId);
    if (!found) return null;
    await mark(isFavKey(found.key) ? "Removed from Favorites" : "Unpinned");
    // A favorite may have a tab in several spaces: each keeps the one it is in.
    const tabs = await findBoundTabs(state, itemId);
    for (const tab of tabs) {
      await clearTabItem(tab.id);
      const spaceId =
        (await getTabSpace(tab.id)) ||
        spaceIdForTab ||
        found.spaceId ||
        (await getWindowSpace(tab.windowId, state));
      await setTabSpace(tab.id, spaceId);
    }
    await writeList(found.key, found.list.filter((i) => i.id !== itemId));
    await dropIcon(itemId);
    notify();
    return tabs[0] || null;
  }

  /** The first of `tabs` that lives in `spaceId`. */
  async function firstInSpace(tabs, spaceId) {
    for (const tab of tabs) if ((await getTabSpace(tab.id)) === spaceId) return tab;
    return null;
  }

  /** Navigate the item's tab back to its saved URL. */
  async function resetItem(itemId, spaceId = null) {
    const state = await getState();
    const found = findItem(state, itemId);
    const tab = found && (await findBoundTab(state, itemId, spaceId));
    if (tab) await browser.tabs.update(tab.id, { url: found.item.url });
  }

  /** Save the item tab's current page as the item's URL. */
  async function saveCurrentUrl(itemId, spaceId = null) {
    const state = await getState();
    const found = findItem(state, itemId);
    const tab = found && (await findBoundTab(state, itemId, spaceId));
    if (!tab || !isFavoritable(tab.url)) return;
    const updated = {
      ...found.item,
      url: tab.url,
      title: tab.title || tab.url,
      icon: syncableIcon(tab.favIconUrl) || found.item.icon,
    };
    await writeList(found.key, found.list.map((i) => (i.id === itemId ? updated : i)));
    await cacheIcon(itemId, tab.favIconUrl);
  }

  /* ---------- Folders (pinned section) ---------- */

  /**
   * New folder in a space's pinned list holding existing pinned items
   * (`itemIds`) and/or open tabs (`tabIds`, pinned on the way in). It takes the
   * place of the first selected pinned item, or goes to the end.
   */
  async function createFolder(spaceId, { name = "New Folder", itemIds = [], tabIds = [] } = {}) {
    const state = await getState();
    await mark("Folder added");
    const key = pinKey(spaceId);
    const list = listFor(state, key).slice();
    const folder = { id: uid(), type: "folder", name, open: true };
    const picked = new Set(itemIds);
    const moved = list.filter((i) => picked.has(i.id) && !isFolder(i));
    const firstAt = list.findIndex((i) => moved.includes(i));
    const rest = list.filter((i) => !moved.includes(i));
    const inside = moved.map((i) => ({ ...i, parent: folder.id }));

    // Tabs: reuse their existing item if they already have one, else pin them.
    for (const tabId of tabIds) {
      const tab = await browser.tabs.get(tabId).catch(() => null);
      if (!tab || !isFavoritable(tab.url)) continue;
      const bound = await getTabItem(tab.id);
      if (bound && findItem(state, bound)) continue;
      const item = { id: uid(), url: tab.url, title: tab.title || tab.url, icon: syncableIcon(tab.favIconUrl), parent: folder.id };
      inside.push(item);
      await setTabItem(tab.id, item.id);
      await setTabSpace(tab.id, spaceId);
      await cacheIcon(item.id, tab.favIconUrl);
    }
    const at = firstAt >= 0 ? rest.indexOf(list.slice(firstAt).find((i) => rest.includes(i))) : -1;
    if (at >= 0) rest.splice(at, 0, folder, ...inside);
    else rest.push(folder, ...inside);
    await writeList(key, rest);
    notify();
    return folder;
  }

  async function updateFolder(folderId, patch) {
    const state = await getState();
    const found = findItem(state, folderId);
    if (!found || !isFolder(found.item)) return;
    if ("name" in patch) await mark("Folder renamed");
    const list = found.list.map((i) => (i.id === folderId ? { ...i, ...patch } : i));
    await writeList(found.key, list);
    notify();
  }

  /** Remove a folder; its items move to the top level (keepItems) or are removed too. */
  async function deleteFolder(folderId, { keepItems = true } = {}) {
    const state = await getState();
    const found = findItem(state, folderId);
    if (!found || !isFolder(found.item)) return;
    await mark(keepItems ? "Folder ungrouped" : "Folder deleted");
    const children = found.list.filter((i) => i.parent === folderId);
    if (!keepItems) {
      const tabs = await browser.tabs.query({});
      const { bound } = await scanTabs(tabs, state);
      for (const child of children) {
        const tab = bound.get(child.id);
        if (tab) {
          await clearTabItem(tab.id);
          await setTabSpace(tab.id, found.spaceId);
        }
        await dropIcon(child.id);
      }
    }
    const list = found.list
      .filter((i) => i.id !== folderId && (keepItems || i.parent !== folderId))
      .map((i) => {
        if (i.parent !== folderId) return i;
        const { parent, ...rest } = i;
        return rest;
      });
    await writeList(found.key, list);
    notify();
  }

  /* ---------- Undo ----------
   * A drag lands in the pins instead of the list, the wrong tab gets closed:
   * Cmd/Ctrl+Z in the sidebar puts it back. Instead of an inverse for every
   * action, each action first records what the lists and the tabs looked like,
   * and undo restores that. The stack lives in storage.session, so the
   * background and every sidebar share one history and it survives the event
   * page being suspended — and starts empty after a restart, like Firefox's
   * own undo.
   */

  const UNDO_KEY = "undo";
  const REDO_KEY = "redo";
  const UNDO_MAX = 12;
  const UNDO_BYTES = 2_000_000; // storage.session is not endless; big imports aren't undo material
  const COALESCE_MS = 500; // one gesture can touch a list, a tab and a space

  /** The lists and the tabs as they are now. */
  async function snapshot() {
    const state = await getState();
    const lists = {};
    for (const [key, list] of state.favLists) lists[key] = list;
    for (const [spaceId, list] of state.pins) lists[pinKey(spaceId)] = list;
    const open = await browser.tabs.query({ windowType: "normal" });
    const tabs = [];
    for (const t of open) {
      if (t.incognito) continue; // private tabs are in no space and keep no history
      tabs.push({
        id: t.id,
        windowId: t.windowId,
        index: t.index,
        url: t.url,
        item: (await getTabItem(t.id)) || null,
        space: (await getTabSpace(t.id)) || null,
      });
    }
    return { lists, tabs };
  }

  async function readStack(key) {
    const got = await browser.storage.session.get(key).catch(() => ({}));
    return Array.isArray(got[key]) ? got[key] : [];
  }

  function trimStack(stack) {
    if (stack.length > UNDO_MAX) stack.splice(0, stack.length - UNDO_MAX);
    while (stack.length > 1 && JSON.stringify(stack).length > UNDO_BYTES) stack.shift();
    return stack;
  }

  /**
   * Remember where things stand, as the point `label` goes back to. Marks from
   * one gesture land in the same breath (a drop moves an item, then the tab),
   * so they keep the first state and the last label, and restore as widely as
   * the widest of them asked.
   *
   * `tabs`: the action closes or moves tabs, so undo reopens and reorders them.
   * `quiet`: nothing worth a word on screen (a reorder you can see happening).
   */
  async function mark(label, { tabs = false, quiet = false } = {}) {
    const stack = await readStack(UNDO_KEY);
    const top = stack[stack.length - 1];
    if (top && Date.now() - top.at < COALESCE_MS) {
      top.at = Date.now();
      top.label = label;
      top.tabs = top.tabs || tabs;
      top.quiet = top.quiet && quiet;
    } else {
      stack.push({ at: Date.now(), label, tabs, quiet, snap: await snapshot() });
      trimStack(stack);
    }
    // A new action is a new future: whatever was undone can't be redone now.
    await browser.storage.session.set({ [UNDO_KEY]: stack, [REDO_KEY]: [] });
  }

  /**
   * Tabs the action replaced the originals with (moving a tab to a space of
   * another container reopens it there). Undo brings the originals back, so
   * these go: without this there would be two of the same page.
   */
  async function markReplaced(tabId) {
    const stack = await readStack(UNDO_KEY);
    const top = stack[stack.length - 1];
    if (!top) return;
    top.close = [...(top.close || []), tabId];
    top.tabs = true;
    await browser.storage.session.set({ [UNDO_KEY]: stack });
  }

  let restoring = false;

  /** Put the lists and the tabs back the way `entry` found them. */
  async function restore(entry) {
    const { lists, tabs } = entry.snap;
    // Lists first: a tab's binding only counts while the item it names exists.
    const state = await getState();
    const now = {};
    for (const [key, list] of state.favLists) now[key] = list;
    for (const [spaceId, list] of state.pins) now[pinKey(spaceId)] = list;
    const writes = {};
    for (const [key, list] of Object.entries(lists)) {
      if (JSON.stringify(now[key] || []) !== JSON.stringify(list)) writes[key] = list;
    }
    // A list the action brought into being (a new space's pins) goes back to
    // nothing; one the action emptied is already in the snapshot.
    for (const key of Object.keys(now)) if (!(key in lists) && now[key].length) writes[key] = [];
    if (Object.keys(writes).length) await writeLists(writes);

    const live = new Map((await browser.tabs.query({ windowType: "normal" })).map((t) => [t.id, t]));
    const ids = new Map(); // tab id in the snapshot -> tab id now
    for (const t of tabs) if (live.has(t.id)) ids.set(t.id, t.id);
    if (entry.tabs) {
      const gone = tabs.filter((t) => !ids.has(t.id) && isFavoritable(t.url));
      if (gone.length) {
        const closed = await browser.sessions.getRecentlyClosed({ maxResults: 25 }).catch(() => []);
        const taken = new Set();
        for (const t of gone) {
          const hit = closed.find((s) => s.tab && s.tab.url === t.url && !taken.has(s.tab.sessionId));
          if (!hit) continue;
          taken.add(hit.tab.sessionId);
          const back = await browser.sessions.restore(hit.tab.sessionId).catch(() => null);
          if (back?.tab) ids.set(t.id, back.tab.id);
        }
      }
    }
    // Earliest first, so each move lands where the ones before it left room.
    for (const t of [...tabs].sort((a, b) => a.index - b.index)) {
      const id = ids.get(t.id);
      if (id === undefined) continue;
      const item = (await getTabItem(id)) || null;
      if (item !== t.item) await (t.item ? setTabItem(id, t.item) : clearTabItem(id));
      const space = (await getTabSpace(id)) || null;
      if (space !== t.space) await (t.space ? setTabSpace(id, t.space) : clearTabSpace(id));
      if (!entry.tabs) continue;
      const tab = await browser.tabs.get(id).catch(() => null);
      if (tab && (tab.index !== t.index || tab.windowId !== t.windowId)) {
        await browser.tabs.move(id, { windowId: t.windowId, index: t.index }).catch(() => {});
      }
    }
    if (entry.close?.length) {
      const stale = entry.close.filter((id) => live.has(id));
      if (stale.length) {
        markClosing(stale);
        await browser.tabs.remove(stale).catch(() => {});
      }
    }
    for (const win of await browser.windows.getAll({ windowTypes: ["normal"] })) {
      await syncVisibility(win.id).catch(() => {});
    }
    notify();
  }

  /** Step back one action. Returns its label, or null when there is nothing. */
  async function undo() {
    return step(UNDO_KEY, REDO_KEY);
  }

  /** Step forward again, as long as nothing has happened since the undo. */
  async function redo() {
    return step(REDO_KEY, UNDO_KEY);
  }

  async function step(fromKey, toKey) {
    if (restoring) return null;
    restoring = true;
    try {
      const from = await readStack(fromKey);
      const entry = from.pop();
      if (!entry) return null;
      const to = await readStack(toKey);
      to.push({ at: Date.now(), label: entry.label, tabs: entry.tabs, quiet: entry.quiet, snap: await snapshot() });
      trimStack(to);
      await browser.storage.session.set({ [fromKey]: from, [toKey]: to });
      await restore(entry);
      return entry.label;
    } finally {
      restoring = false;
    }
  }

  /** What the next Cmd+Z and Cmd+Shift+Z would take back, for the sidebar. */
  async function undoState() {
    const [undoStack, redoStack] = await Promise.all([readStack(UNDO_KEY), readStack(REDO_KEY)]);
    const last = (stack) => (stack.length ? stack[stack.length - 1].label : null);
    return { undo: last(undoStack), redo: last(redoStack) };
  }

  /* ---------- Tab badges from other extensions ---------- */

  /* ---------- Which container a page was seen in ----------
   * Firefox's history has no container: a visit is a visit, whichever cookie
   * jar it happened in (HistoryItem is {id, url, title, lastVisitTime,
   * visitCount, typedCount}). Arc keeps its own note of where it saw a page so
   * the command bar and address bar can suggest this space's pages. Pages Arc
   * never saw — everything visited before this, or in another browser session —
   * have no container and stay visible everywhere. */

  async function getVisits() {
    if (visitCache) return visitCache;
    const { [VISITS_KEY]: visits = {} } = await browser.storage.local.get(VISITS_KEY);
    visitCache = visits;
    return visits;
  }

  /** Note that `url` was seen in `cookieStoreId`. */
  async function recordVisit(url, cookieStoreId) {
    if (!/^https?:\/\//i.test(url || "") || !cookieStoreId) return;
    const visits = await getVisits();
    const entry = visits[url] || { s: [], t: 0 };
    // Reloads and in-page navigation land here over and over, and every note
    // rewrites the whole table: nothing new to say, nothing to write.
    if (entry.s.includes(cookieStoreId) && Date.now() - entry.t < 60_000) return;
    if (!entry.s.includes(cookieStoreId)) entry.s = [...entry.s, cookieStoreId].slice(-4);
    entry.t = Date.now();
    visits[url] = entry;
    const urls = Object.keys(visits);
    if (urls.length > MAX_VISITS) {
      // Drop the oldest; this is a hint for suggestions, not a history of record.
      urls
        .sort((a, b) => (visits[a].t || 0) - (visits[b].t || 0))
        .slice(0, urls.length - MAX_VISITS)
        .forEach((u) => delete visits[u]);
    }
    visitCache = visits;
    await browser.storage.local.set({ [VISITS_KEY]: visits });
  }

  /** True when `url` belongs in `cookieStoreId`'s suggestions. */
  async function seenInContainer(url, cookieStoreId) {
    if (!cookieStoreId) return true;
    const visits = await getVisits();
    const entry = visits[url];
    return !entry || entry.s.includes(cookieStoreId);
  }

  const MAX_BADGES = 200; // per extension
  const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
  const BADGE_ICONS = ["bot", "sparkles"]; // drawn by the sidebar (Lucide); no outside SVG
  const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

  // One write at a time: each one reads and rewrites the whole badge map.
  let badgeWrites = Promise.resolve();

  /** Replace the badges `extensionId` shows on tabs. Only plain text, hex colors and known icon names get through. */
  function setBadges(extensionId, badges) {
    const write = badgeWrites.then(() => writeBadges(extensionId, badges));
    badgeWrites = write.catch(() => {});
    return write;
  }

  async function writeBadges(extensionId, badges) {
    const clean = (Array.isArray(badges) ? badges : [])
      .slice(0, MAX_BADGES)
      .filter((b) => Number.isInteger(b?.tabId) && (text(b.label, 12) || BADGE_ICONS.includes(b.icon)))
      .map((b) => ({
        tabId: b.tabId,
        label: text(b.label, 12),
        title: text(b.title, 120),
        color: HEX_COLOR.test(b.color || "") ? b.color : "",
        icon: BADGE_ICONS.includes(b.icon) ? b.icon : "",
        position: b.position === "start" ? "start" : "end",
        pulse: b.pulse === true,
      }));
    const { [BADGES_KEY]: all = {} } = await browser.storage.session.get(BADGES_KEY);
    if (clean.length) all[extensionId] = clean;
    else delete all[extensionId];
    await browser.storage.session.set({ [BADGES_KEY]: all });
    await rememberProvider(extensionId);
  }

  /** Badges by tab id, from every extension. */
  async function getBadges() {
    const { [BADGES_KEY]: all = {} } = await browser.storage.session.get(BADGES_KEY).catch(() => ({}));
    const byTab = new Map();
    for (const badges of Object.values(all)) {
      for (const b of badges) byTab.set(b.tabId, [...(byTab.get(b.tabId) || []), b]);
    }
    return byTab;
  }

  /* ---------- What another extension is doing in a tab ----------
   * A line under the tab's title, for an extension that works a tab by itself:
   * Tab Driver writes what the agent is up to ("Filling form…"), and "Done"
   * when it lets go. One line per tab — the extension that wrote last wins,
   * since two agents in one tab is not a thing worth laying out. */

  const MAX_STATUSES = 200; // per extension

  /** Replace the status lines `extensionId` shows on tabs. */
  function setTabStatus(extensionId, statuses) {
    const write = badgeWrites.then(() => writeTabStatus(extensionId, statuses));
    badgeWrites = write.catch(() => {});
    return write;
  }

  async function writeTabStatus(extensionId, statuses) {
    const { [STATUS_KEY]: all = {} } = await browser.storage.session.get(STATUS_KEY);
    const before = all[extensionId] || [];
    const at = new Map(before.map((s) => [s.tabId, s]));
    const clean = (Array.isArray(statuses) ? statuses : [])
      .slice(0, MAX_STATUSES)
      .filter((s) => Number.isInteger(s?.tabId) && text(s.text, 64))
      .map((s) => {
        const line = text(s.text, 64);
        const was = at.get(s.tabId);
        return {
          tabId: s.tabId,
          text: line,
          busy: s.busy !== false,
          // When the line last changed, so the sidebar can let a finished one fade.
          at: was && was.text === line ? was.at : Date.now(),
        };
      });
    if (clean.length) all[extensionId] = clean;
    else delete all[extensionId];
    await browser.storage.session.set({ [STATUS_KEY]: all });
    await rememberProvider(extensionId);
  }

  /** Status line by tab id: { text, busy, at, extensionId }. */
  async function getTabStatuses() {
    const { [STATUS_KEY]: all = {} } = await browser.storage.session.get(STATUS_KEY).catch(() => ({}));
    const byTab = new Map();
    for (const [extensionId, statuses] of Object.entries(all)) {
      for (const s of statuses) byTab.set(s.tabId, { ...s, extensionId });
    }
    return byTab;
  }

  /* ---------- Tab menu items from other extensions ---------- */

  const MAX_MENU_ITEMS = 5; // per extension
  const tabIdList = (v) => (Array.isArray(v) ? v.filter(Number.isInteger).slice(0, 1000) : null);

  /** Replace the tab menu items `extensionId` adds. Titles are plain text. */
  function setTabMenu(extensionId, items) {
    const write = badgeWrites.then(() => writeTabMenu(extensionId, items));
    badgeWrites = write.catch(() => {});
    return write;
  }

  async function writeTabMenu(extensionId, items) {
    const clean = (Array.isArray(items) ? items : [])
      .slice(0, MAX_MENU_ITEMS)
      .filter((m) => /^[\w-]{1,64}$/.test(m?.id || "") && text(m.title, 60))
      .map((m) => ({ id: m.id, title: text(m.title, 60), tabIds: tabIdList(m.tabIds), exceptTabIds: tabIdList(m.exceptTabIds) }));
    const { [TAB_MENU_KEY]: all = {} } = await browser.storage.session.get(TAB_MENU_KEY);
    if (clean.length) all[extensionId] = clean;
    else delete all[extensionId];
    await browser.storage.session.set({ [TAB_MENU_KEY]: all });
    await rememberProvider(extensionId);
  }

  /** Menu items other extensions want on `tabId`, as [{ extensionId, id, title }]. */
  async function tabMenuFor(tabId) {
    const { [TAB_MENU_KEY]: all = {} } = await browser.storage.session.get(TAB_MENU_KEY).catch(() => ({}));
    const out = [];
    for (const [extensionId, items] of Object.entries(all)) {
      for (const m of items) {
        if (m.tabIds && !m.tabIds.includes(tabId)) continue;
        if (m.exceptTabIds?.includes(tabId)) continue;
        out.push({ extensionId, id: m.id, title: m.title });
      }
    }
    return out;
  }

  async function rememberProvider(extensionId) {
    const { [BADGE_PROVIDERS_KEY]: providers = [] } = await browser.storage.local.get(BADGE_PROVIDERS_KEY);
    if (!providers.includes(extensionId)) {
      await browser.storage.local.set({ [BADGE_PROVIDERS_KEY]: [...providers, extensionId] });
    }
  }

  /**
   * Drop the badges and menu items of extensions that are gone (disabled or removed): they can't
   * clear their own. A message to a missing extension fails; one that's there just ignores it.
   * `force` skips the 10 s throttle.
   */
  let lastProviderCheck = 0;
  async function pruneProviders(force = false) {
    if (!force && Date.now() - lastProviderCheck < 10000) return;
    lastProviderCheck = Date.now();
    const [{ [BADGES_KEY]: badges = {} }, { [TAB_MENU_KEY]: menus = {} }, { [STATUS_KEY]: statuses = {} }] = await Promise.all([
      browser.storage.session.get(BADGES_KEY).catch(() => ({})),
      browser.storage.session.get(TAB_MENU_KEY).catch(() => ({})),
      browser.storage.session.get(STATUS_KEY).catch(() => ({})),
    ]);
    const ids = new Set([...Object.keys(badges), ...Object.keys(menus), ...Object.keys(statuses)]);
    await Promise.all([...ids].map((id) =>
      browser.runtime.sendMessage(id, { type: "arcsidebar:ping" }).catch(() =>
        Promise.all([setBadges(id, []), setTabMenu(id, []), setTabStatus(id, [])]))));
  }

  /** Badges and menu items live in session storage: ask the extensions that set them before to send them again. */
  async function announceToBadgeProviders() {
    const { [BADGE_PROVIDERS_KEY]: providers = [] } = await browser.storage.local.get(BADGE_PROVIDERS_KEY);
    for (const id of providers) browser.runtime.sendMessage(id, { type: "arcsidebar:ready" }).catch(() => {});
  }

  return {
    bindKey,
    markClosing,
    takeClosing,
    setBadges,
    getBadges,
    setTabMenu,
    tabMenuFor,
    setTabStatus,
    getTabStatuses,
    pruneProviders,
    announceToBadgeProviders,
    BADGES_KEY,
    STATUS_KEY,
    FAV_KEY,
    favKey,
    isFavKey,
    SPACES_KEY,
    PIN_PREFIX,
    ICON_KEY,
    COLORS,
    pinKey,
    isFavoritable,
    isNewTabUrl,
    isFirefoxNewTab,
    notify,
    getState,
    findItem,
    getIconCache,
    cacheIcon,
    getTabItem,
    getTabSpace,
    setTabSpace,
    scanTabs,
    recordVisit,
    seenInContainer,
    getWindowSpace,
    rememberActive,
    createTabInSpace,
    topIndexOfSpace,
    switchSpace,
    syncVisibility,
    focusTab,
    saveSpace,
    containerName,
    ownsContainer,
    adoptArcContainers,
    rememberContainer,
    unusedContainers,
    removeContainer,
    moveSpace,
    spaceTabs,
    deleteSpace,
    moveTabToSpace,
    adoptTab,
    convertNativePin,
    forgetBlankClosedTabs,
    importSpaces,
    openItem,
    addItem,
    moveItem,
    removeItem,
    resetItem,
    saveCurrentUrl,
    mark,
    undo,
    redo,
    undoState,
    isFolder,
    createFolder,
    updateFolder,
    deleteFolder,
  };
})();
