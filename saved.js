// What we remember about each container, so that nothing is lost when its
// windows close:
//   groups: its groups, in order
//   tabs:   the tabs in each group, by group id
//   window: the group, pinned tabs and ungrouped tabs of its last used window

const closingWindows = new Set();

const savedKey = (container) => `saved:${container}`;

async function getSaved(container) {
  const key = savedKey(container);
  const saved = (await browser.storage.local.get(key))[key];
  return saved && !Array.isArray(saved.tabs) ? saved : recoverSaved(container, saved);
}

// Firefox clears our storage when a temporary add-on goes away, but keeps the
// copy in each window. Also convert groups from when each window had its own.
async function recoverSaved(container, old) {
  const windows = await getWindows(container);
  const copies = await Promise.all(
    windows.map((id) => browser.sessions.getWindowValue(id, "saved")),
  );
  const [latest] = copies.filter(Boolean).sort((a, b) => b.savedAt - a.savedAt);
  if (latest) {
    return latest;
  }

  const saved = { groups: [], tabs: {}, window: { currentGroup: UNGROUPED, tabs: [] } };
  const oldGroups = await Promise.all(
    windows.map((id) => browser.sessions.getWindowValue(id, "groups")),
  );
  for (const group of [...(old?.groups ?? []), ...oldGroups.flatMap((groups) => groups ?? [])]) {
    if (!saved.groups.some(({ id }) => id === group.id)) {
      saved.groups.push(group);
    }
  }
  if (old) {
    const isLoose = (tab) => tab.pinned || tab.group === UNGROUPED;
    saved.window = { currentGroup: old.currentGroup, tabs: old.tabs.filter(isLoose) };
    for (const { id } of old.groups) {
      saved.tabs[id] = old.tabs.filter((tab) => !isLoose(tab) && tab.group === id);
    }
  }
  return saved;
}

async function updateSaved(container, change) {
  const saved = await getSaved(container);
  change(saved);
  saved.savedAt = Date.now();
  await browser.storage.local.set({ [savedKey(container)]: saved });
  await Promise.all(
    (await getWindows(container)).map((id) =>
      browser.sessions.setWindowValue(id, "saved", saved),
    ),
  );
}

async function saveWindow(windowId) {
  const container = await getContainer(windowId);
  if (!container) {
    return;
  }
  const currentGroup = await getCurrentGroup(windowId);
  const isLastUsed = (await findLastUsedWindow(container)) === windowId;
  const tabs = (await getTabs(windowId)).filter((tab) => !tab.isPlaceholder);
  // A closing window loses its tabs one by one: keep what it had before.
  if (closingWindows.has(windowId)) {
    return;
  }
  const describe = ({ url, title, pinned, active }) => ({ url, title, pinned, active });
  await updateSaved(container, (saved) => {
    for (const { id } of saved.groups) {
      const inGroup = tabs.filter((tab) => !tab.pinned && tab.group === id);
      if (inGroup.length > 0) {
        saved.tabs[id] = inGroup.map(describe);
      }
    }
    if (isLastUsed) {
      const loose = tabs.filter((tab) => tab.pinned || tab.group === UNGROUPED);
      saved.window = { currentGroup, tabs: loose.map(describe) };
    }
  });
}

function queueSave(windowId) {
  if (windowId !== browser.windows.WINDOW_ID_NONE) {
    enqueue(() => !closingWindows.has(windowId) && saveWindow(windowId));
  }
}

// Reopen remembered tabs in a group, and return the one that was selected.
async function reopenTabs(windowId, container, tabs, group) {
  let selected;
  for (const { url, title, pinned, active } of tabs) {
    // Firefox does not let extensions open its own pages, such as Settings.
    if (!/^https?:/.test(url)) {
      continue;
    }
    const tab = await browser.tabs.create({
      windowId,
      cookieStoreId: container,
      url,
      active: false,
      // Tabs load when their group is shown. Firefox does not allow this for pinned ones.
      ...(pinned ? { pinned } : { discarded: true, title }),
    });
    await setTabGroup(tab.id, group);
    if (active && !pinned) {
      selected = tab.id;
    }
  }
  return selected;
}

// Fill a new window with what its container had, in place of its blank tabs.
async function fillWindow(windowId, container) {
  const { groups, window } = await getSaved(container);
  const blankTabs = (await browser.tabs.query({ windowId })).map((tab) => tab.id);
  blankTabs.forEach((id) => removedTabs.add(id));

  const select = await reopenTabs(windowId, container, window.tabs, UNGROUPED);
  if (groups.some(({ id }) => id === window.currentGroup)) {
    await openGroup(windowId, window.currentGroup);
  } else {
    await showGroup(windowId, UNGROUPED, { select, leavePinned: true });
  }
  await browser.tabs.remove(blankTabs);
}

browser.tabs.onRemoved.addListener((tabId, { windowId, isWindowClosing }) => {
  if (isWindowClosing) {
    closingWindows.add(windowId);
  } else {
    queueSave(windowId);
  }
});

browser.tabs.onCreated.addListener(({ windowId }) => queueSave(windowId));
browser.tabs.onActivated.addListener(({ windowId }) => queueSave(windowId));
browser.tabs.onMoved.addListener((tabId, { windowId }) => queueSave(windowId));
browser.tabs.onAttached.addListener((tabId, { newWindowId }) => queueSave(newWindowId));
browser.tabs.onDetached.addListener((tabId, { oldWindowId }) => queueSave(oldWindowId));
browser.windows.onFocusChanged.addListener(queueSave);

browser.tabs.onUpdated.addListener(
  (tabId, { status, url, pinned }, { windowId }) => {
    if (url !== undefined || pinned !== undefined || status === "complete") {
      queueSave(windowId);
    }
  },
  { properties: ["url", "pinned", "status"] },
);

browser.contextualIdentities.onRemoved.addListener(({ contextualIdentity }) =>
  browser.storage.local.remove(savedKey(contextualIdentity.cookieStoreId)),
);
