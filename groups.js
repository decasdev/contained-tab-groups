// Tab groups are our own, not Firefox's: Firefox keeps showing the names of
// hidden groups. They belong to a container, and all its windows share them.
// A window stores which group it shows, and each tab stores the group it is in.
//
// Firefox keeps a tab in one window, so a group's tabs are in one window too.
// Other windows that are in the same group show a placeholder page instead.

const UNGROUPED = "ungrouped";

const removedTabs = new Set();
const movedTabs = new Set();
let queue = Promise.resolve();

// Run changes one at a time, so tab events never see a half-finished switch.
function enqueue(task) {
  const result = queue.then(task);
  queue = result.catch(console.error);
  return result;
}

async function getGroups(windowId) {
  const container = await getContainer(windowId);
  return container ? (await getSaved(container)).groups : [];
}

async function getCurrentGroup(windowId) {
  const current = await browser.sessions.getWindowValue(windowId, "currentGroup");
  const groups = await getGroups(windowId);
  return groups.some(({ id }) => id === current) ? current : UNGROUPED;
}

function setTabGroup(tabId, group) {
  return browser.sessions.setTabValue(tabId, "group", group);
}

// The window's tabs, each with its group. Pinned tabs show in every group.
async function getTabs(windowId) {
  const ids = (await getGroups(windowId)).map(({ id }) => id);
  const tabs = await browser.tabs.query({ windowId });
  return Promise.all(
    tabs
      .filter((tab) => !removedTabs.has(tab.id))
      .map(async (tab) => {
        const group = await browser.sessions.getTabValue(tab.id, "group");
        const isPlaceholder =
          (await browser.sessions.getTabValue(tab.id, "placeholder")) === true &&
          !/^https?:/.test(tab.url);
        return { ...tab, group: ids.includes(group) ? group : UNGROUPED, isPlaceholder };
      }),
  );
}

async function getTabsInGroup(windowId, group) {
  return (await getTabs(windowId)).filter(
    (tab) => !tab.pinned && !tab.isPlaceholder && tab.group === group,
  );
}

async function getOtherWindows(windowId) {
  const container = await getContainer(windowId);
  return container ? (await getWindows(container)).filter((id) => id !== windowId) : [];
}

async function isShownElsewhere(windowId, group) {
  if (group === UNGROUPED) {
    return false;
  }
  for (const id of await getOtherWindows(windowId)) {
    if ((await getCurrentGroup(id)) === group && (await getTabsInGroup(id, group)).length > 0) {
      return true;
    }
  }
  return false;
}

async function addPlaceholder(windowId, group) {
  const { name } = (await getGroups(windowId)).find(({ id }) => id === group);
  const [active] = await browser.tabs.query({ windowId, active: true });
  const tab = await browser.tabs.create({
    windowId,
    cookieStoreId: await getContainer(windowId),
    url: browser.runtime.getURL(`elsewhere.html?${new URLSearchParams({ group, name })}`),
    active: !active?.pinned,
  });
  await browser.sessions.setTabValue(tab.id, "placeholder", true);
  await setTabGroup(tab.id, group);
}

// Run a task as if the window's placeholders were gone, then close them.
async function withoutPlaceholders(windowId, task) {
  const placeholders = (await getTabs(windowId)).filter((tab) => tab.isPlaceholder);
  const ids = placeholders.map((tab) => tab.id);
  ids.forEach((id) => removedTabs.add(id));
  await task();
  await browser.tabs.remove(ids);
}

function getLastUsed(tabs) {
  return tabs.reduce((a, b) => (b.lastAccessed > a.lastAccessed ? b : a));
}

// Show one group and hide the others. Without a tab to select, stay on the
// current tab if it is still visible, or go to the last one used in the group.
async function showGroup(windowId, group, { select, leavePinned = false } = {}) {
  const tabs = await getTabs(windowId);
  await Promise.all(tabs.map((tab) => setTabGroup(tab.id, tab.group)));
  await browser.sessions.setWindowValue(windowId, "currentGroup", group);

  const inGroup = tabs.filter((tab) => !tab.pinned && tab.group === group);
  const others = tabs.filter((tab) => !tab.pinned && tab.group !== group);

  if (inGroup.length === 0 && (await isShownElsewhere(windowId, group))) {
    await addPlaceholder(windowId, group);
  } else if (inGroup.length === 0) {
    const container = await getContainer(windowId);
    const tab = await browser.tabs.create({
      windowId,
      ...(container && { cookieStoreId: container }),
    });
    await setTabGroup(tab.id, group);
  } else {
    await browser.tabs.show(inGroup.map((tab) => tab.id));
    const active = tabs.find((tab) => tab.active);
    const canStay = active && (active.pinned ? !leavePinned : active.group === group);
    if (select !== undefined || !canStay) {
      await browser.tabs.update(select ?? getLastUsed(inGroup).id, { active: true });
    }
    // Restored tabs start out unloaded, without an icon.
    const unloaded = inGroup.filter((tab) => tab.discarded && tab.id !== select);
    await Promise.all(unloaded.map((tab) => browser.tabs.reload(tab.id)));
  }
  if (others.length > 0) {
    await browser.tabs.hide(others.map((tab) => tab.id));
  }
}

// Show a group with its tabs in this window: bring them from the window they
// are in, or reopen the ones it had.
async function openGroup(windowId, group) {
  await withoutPlaceholders(windowId, async () => {
    const select = group === UNGROUPED ? undefined : await gatherTabs(windowId, group);
    await showGroup(windowId, group, { select, leavePinned: true });
  });
}

// Returns the tab to select, unless the window is already on one in the group.
async function gatherTabs(windowId, group) {
  const here = await getTabsInGroup(windowId, group);
  const elsewhere = [];
  for (const id of await getOtherWindows(windowId)) {
    const tabs = await getTabsInGroup(id, group);
    if (tabs.length > 0 && (await getCurrentGroup(id)) === group) {
      await addPlaceholder(id, group);
    }
    elsewhere.push(...tabs);
  }
  if (elsewhere.length > 0) {
    const ids = elsewhere.map((tab) => tab.id);
    ids.forEach((id) => movedTabs.add(id));
    await browser.tabs.move(ids, { windowId, index: -1 });
    await Promise.all(ids.map((id) => setTabGroup(id, group)));
    return here.some((tab) => tab.active) ? undefined : getLastUsed(elsewhere).id;
  }
  if (here.length === 0) {
    const container = await getContainer(windowId);
    const { tabs } = await getSaved(container);
    return reopenTabs(windowId, container, tabs[group] ?? [], group);
  }
}

// Opening a tab in a window with a placeholder brings the group there.
async function claimGroup(windowId) {
  const group = await getCurrentGroup(windowId);
  if (
    (await getTabsInGroup(windowId, group)).length > 0 &&
    (await isShownElsewhere(windowId, group))
  ) {
    await openGroup(windowId, group);
  }
}

// When no window shows a group anymore, give it back to one waiting for it.
async function returnGroups() {
  for (const { id } of await browser.windows.getAll({ windowTypes: ["normal"] })) {
    if (closingWindows.has(id)) {
      continue;
    }
    const group = await getCurrentGroup(id);
    const isWaiting = (await getTabs(id)).some((tab) => tab.isPlaceholder && tab.group === group);
    if (isWaiting && !(await isShownElsewhere(id, group))) {
      await openGroup(id, group);
    }
  }
}

async function addGroup(windowId, name) {
  const container = await getContainer(windowId);
  const group = { id: crypto.randomUUID(), name };
  await updateSaved(container, (saved) => saved.groups.push(group));
  await showGroup(windowId, group.id);
}

async function deleteGroup(windowId, group) {
  const container = await getContainer(windowId);
  for (const id of await getWindows(container)) {
    if ((await getCurrentGroup(id)) === group) {
      await showGroup(id, UNGROUPED, { leavePinned: true });
    }
    const tabs = await getTabs(id);
    await browser.tabs.remove(
      tabs.filter((tab) => !tab.pinned && tab.group === group).map((tab) => tab.id),
    );
  }
  await updateSaved(container, (saved) => {
    saved.groups = saved.groups.filter(({ id }) => id !== group);
    delete saved.tabs[group];
  });
}

async function reorderGroups(windowId, order) {
  await updateSaved(await getContainer(windowId), ({ groups }) =>
    groups.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)),
  );
}

async function describeWindow(windowId) {
  const container = await getContainer(windowId);
  const { groups, tabs } = container ? await getSaved(container) : { groups: [], tabs: {} };
  const openTabs = (
    await Promise.all((container ? await getWindows(container) : []).map(getTabs))
  ).flat();
  return {
    container,
    currentGroup: await getCurrentGroup(windowId),
    groups: groups.map(({ id, name }) => {
      const open = openTabs.filter(
        (tab) => !tab.pinned && !tab.isPlaceholder && tab.group === id,
      ).length;
      return { id, name, tabCount: open || (tabs[id]?.length ?? 0) };
    }),
    ungrouped: { id: UNGROUPED, name: "Ungrouped tabs" },
  };
}

// A group stays when its last tab goes, with a new tab in it.
async function refillCurrentGroup(windowId) {
  if (closingWindows.has(windowId) || (await getGroups(windowId)).length === 0) {
    return false;
  }
  const current = await getCurrentGroup(windowId);
  const tabs = await getTabs(windowId);
  if (tabs.some((tab) => !tab.pinned && tab.group === current)) {
    return false;
  }
  await showGroup(windowId, current);
  return true;
}

// Hidden tabs come back when the extension restarts, so hide them again.
async function restoreGroups() {
  for (const { id } of await browser.windows.getAll({ windowTypes: ["normal"] })) {
    if ((await getGroups(id)).length > 0) {
      const group = await getCurrentGroup(id);
      await withoutPlaceholders(id, () => showGroup(id, group));
    }
  }
}

const groupActions = {
  showGroup: ({ windowId, group }) => openGroup(windowId, group),
  addGroup: ({ windowId, name }) => addGroup(windowId, name),
  deleteGroup: ({ windowId, group }) => deleteGroup(windowId, group),
  reorderGroups: ({ windowId, order }) => reorderGroups(windowId, order),
};

browser.runtime.onMessage.addListener((message) => {
  if (message.type === "describeWindow") {
    return enqueue(() => describeWindow(message.windowId));
  }
  const action = groupActions[message.type];
  if (action) {
    return enqueue(async () => {
      await action(message);
      await returnGroups();
      await saveWindow(message.windowId);
    });
  }
});

browser.tabs.onCreated.addListener((tab) =>
  enqueue(async () => {
    // A reopened tab already has a group.
    if (!removedTabs.has(tab.id) && !(await browser.sessions.getTabValue(tab.id, "group"))) {
      await setTabGroup(tab.id, await getCurrentGroup(tab.windowId));
      await claimGroup(tab.windowId);
    }
  }),
);

browser.tabs.onRemoved.addListener((tabId, { windowId, isWindowClosing }) => {
  removedTabs.add(tabId);
  if (!isWindowClosing) {
    enqueue(() => refillCurrentGroup(windowId));
  }
});

// Firefox can select a hidden tab, for example from its list of all tabs.
browser.tabs.onActivated.addListener(({ tabId, windowId }) =>
  enqueue(async () => {
    if (removedTabs.has(tabId) || (await refillCurrentGroup(windowId))) {
      return;
    }
    const tab = (await getTabs(windowId)).find(({ id }) => id === tabId);
    if (tab && !tab.pinned && tab.group !== (await getCurrentGroup(windowId))) {
      await showGroup(windowId, tab.group, { select: tabId });
      await claimGroup(windowId);
      await returnGroups();
    }
  }),
);

// A tab dragged to another window joins the group shown there.
browser.tabs.onAttached.addListener((tabId, { newWindowId }) => {
  if (!movedTabs.delete(tabId)) {
    enqueue(async () => {
      await setTabGroup(tabId, await getCurrentGroup(newWindowId));
      await claimGroup(newWindowId);
    });
  }
});

browser.tabs.onDetached.addListener((tabId, { oldWindowId }) =>
  enqueue(() => refillCurrentGroup(oldWindowId)),
);

browser.tabs.onUpdated.addListener(
  (tabId, { pinned, url }, { windowId }) => {
    if (pinned === false) {
      enqueue(async () => setTabGroup(tabId, await getCurrentGroup(windowId)));
    }
    if (url !== undefined) {
      enqueue(() => claimGroup(windowId));
    }
  },
  { properties: ["pinned", "url"] },
);

browser.windows.onRemoved.addListener((windowId) => {
  closingWindows.add(windowId);
  enqueue(returnGroups);
});

browser.runtime.onStartup.addListener(() => enqueue(restoreGroups));
browser.runtime.onInstalled.addListener(() => enqueue(restoreGroups));
