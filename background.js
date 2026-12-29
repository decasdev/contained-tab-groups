// Each window belongs to one container. Firefox saves that link with the
// window, so it comes back when Firefox restores the session.

const NO_CONTAINER = "firefox-default";
const BLANK_PAGES = ["about:blank", "about:home", "about:newtab"];

const replacing = new Set();

async function exists(container) {
  const all = await browser.contextualIdentities.query({});
  return all.some(({ cookieStoreId }) => cookieStoreId === container);
}

async function getContainer(windowId) {
  const container = await browser.sessions.getWindowValue(windowId, "container");
  return container && (await exists(container)) ? container : null;
}

function setContainer(windowId, container) {
  return browser.sessions.setWindowValue(windowId, "container", container);
}

async function getWindows(container) {
  const windows = await browser.windows.getAll({ windowTypes: ["normal"] });
  const found = [];
  for (const { id, incognito } of windows) {
    if (!incognito && (await getContainer(id)) === container) {
      found.push(id);
    }
  }
  return found;
}

async function findLastUsedWindow(container) {
  let found = null;
  let latest = -1;
  for (const id of await getWindows(container)) {
    const focusedAt = (await browser.sessions.getWindowValue(id, "focusedAt")) ?? 0;
    if (focusedAt > latest) {
      found = id;
      latest = focusedAt;
    }
  }
  return found;
}

async function openContainer(container) {
  const existing = await findLastUsedWindow(container);
  if (existing !== null) {
    await browser.windows.update(existing, { focused: true });
    return;
  }
  // Without a URL, Firefox opens the homepage, and fails if its address is
  // incomplete. So start blank, then fill the window.
  const created = await browser.windows.create({
    cookieStoreId: container,
    url: "about:blank",
  });
  await setContainer(created.id, container);
  await fillWindow(created.id, container);
  await browser.storage.local.set({ lastContainer: container });
}

// A tab cannot change container, so open a copy in the right one and close it.
async function moveIntoContainer(tab) {
  const isNewTab = tab.url === "about:newtab" || tab.url === "about:home";
  const isWebPage = /^https?:/.test(tab.url);
  if (tab.incognito || tab.cookieStoreId !== NO_CONTAINER || !(isNewTab || isWebPage)) {
    return;
  }
  if (replacing.has(tab.id)) {
    return;
  }
  replacing.add(tab.id);
  try {
    const container = await getContainer(tab.windowId);
    if (!container) {
      return;
    }
    const { index, active, pinned, groupId, windowId } = await browser.tabs.get(tab.id);
    const copy = await browser.tabs.create({
      cookieStoreId: container,
      windowId,
      index,
      active,
      pinned,
      ...(isWebPage && { url: tab.url }),
    });
    if (groupId !== undefined && groupId !== -1) {
      await browser.tabs.group({ groupId, tabIds: copy.id });
    }
    await browser.tabs.remove(tab.id);
  } finally {
    replacing.delete(tab.id);
  }
}

// Give a new window a container: the one its tab is already in, or the last used.
async function adoptWindow({ id, type, incognito }) {
  if (type !== "normal" || incognito || (await getContainer(id))) {
    return;
  }
  const tabs = await browser.tabs.query({ windowId: id });
  const contained = tabs.find((tab) => tab.cookieStoreId !== NO_CONTAINER);
  if (contained) {
    await setContainer(id, contained.cookieStoreId);
    return;
  }
  const { lastContainer } = await browser.storage.local.get("lastContainer");
  const isBlank = tabs.every((tab) => BLANK_PAGES.includes(tab.url));
  if (isBlank && lastContainer && (await exists(lastContainer))) {
    const isOpen = (await findLastUsedWindow(lastContainer)) !== null;
    await setContainer(id, lastContainer);
    if (!isOpen && (await getSaved(lastContainer)).savedAt) {
      await fillWindow(id, lastContainer);
      return;
    }
    for (const tab of await browser.tabs.query({ windowId: id })) {
      await moveIntoContainer(tab);
    }
  }
}

browser.runtime.onMessage.addListener((message) => {
  if (message.type === "openContainer") {
    return enqueue(() => openContainer(message.container));
  }
});

browser.tabs.onCreated.addListener(moveIntoContainer);

browser.tabs.onUpdated.addListener(
  (tabId, changes, tab) => moveIntoContainer(tab),
  { properties: ["url"] },
);

browser.windows.onCreated.addListener((window) => enqueue(() => adoptWindow(window)));

browser.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === browser.windows.WINDOW_ID_NONE) {
    return;
  }
  await browser.sessions.setWindowValue(windowId, "focusedAt", Date.now());
  const container = await getContainer(windowId);
  if (container) {
    await browser.storage.local.set({ lastContainer: container });
  }
});

browser.runtime.onStartup.addListener(() =>
  enqueue(async () => {
    for (const window of await browser.windows.getAll({ windowTypes: ["normal"] })) {
      await adoptWindow(window);
    }
  }),
);
