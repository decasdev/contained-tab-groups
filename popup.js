const menu = document.getElementById("menu");
const containerList = document.getElementById("containers");
const groupSection = document.getElementById("group-section");
const groupList = document.getElementById("groups");
const ungrouped = document.getElementById("ungrouped");
const newGroupButton = document.getElementById("new-group");
const newGroupForm = document.getElementById("new-group-form");
const newGroupName = document.getElementById("new-group-name");
const message = document.getElementById("message");

let windowId;

function createElement(tag, className, text = "") {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function createButton(className, text, onClick) {
  const button = createElement("button", className, text);
  button.type = "button";
  button.addEventListener("click", onClick);
  return button;
}

function createItem(icon, name, isCurrent, onClick) {
  const button = createButton("item", "", onClick);
  button.append(icon, createElement("span", "name", name));
  if (isCurrent) {
    button.setAttribute("aria-current", "true");
  }
  return button;
}

function createContainer(container, current) {
  const icon = createElement("span", "icon");
  icon.style.backgroundColor = container.colorCode;
  icon.style.maskImage = `url("${container.iconUrl}")`;

  const id = container.cookieStoreId;
  const item = document.createElement("li");
  item.append(
    createItem(icon, container.name, id === current, () =>
      run("open this container", { type: "openContainer", container: id }),
    ),
  );
  return item;
}

function createGroupButton(group, current) {
  return createItem(createElement("span", "icon group"), group.name, group.id === current, () =>
    run("open this group", { type: "showGroup", windowId, group: group.id }),
  );
}

function createGroup(group, current) {
  const remove = createButton("delete", "", () => confirmDelete(item, group));
  remove.title = `Delete ${group.name}`;
  remove.setAttribute("aria-label", remove.title);

  const button = createGroupButton(group, current);
  button.addEventListener("pointerdown", (event) => startDrag(event, item));

  const item = document.createElement("li");
  item.dataset.group = group.id;
  item.append(button, remove);
  return item;
}

// Drag a group up or down. The other groups move around it as it passes them.
function startDrag(down, item) {
  if (down.button !== 0) {
    return;
  }
  const grabbedAt = down.clientY - item.getBoundingClientRect().top;
  const controller = new AbortController();
  const { signal } = controller;
  let dragging = false;

  const move = (event) => {
    if (!dragging && Math.abs(event.clientY - down.clientY) < 5) {
      return;
    }
    if (!dragging) {
      dragging = true;
      // The list now gets the pointer, so letting go does not click the group.
      groupList.setPointerCapture(event.pointerId);
      item.classList.add("dragging");
    }
    const list = groupList.getBoundingClientRect();
    const height = item.offsetHeight;
    const top = Math.min(Math.max(event.clientY - grabbedAt, list.top), list.bottom - height);
    const middleOf = (other) => {
      const box = other.getBoundingClientRect();
      return box.top + box.height / 2;
    };
    while (item.previousElementSibling && top < middleOf(item.previousElementSibling)) {
      item.after(item.previousElementSibling);
    }
    while (item.nextElementSibling && top + height > middleOf(item.nextElementSibling)) {
      item.before(item.nextElementSibling);
    }
    item.style.translate = "none";
    item.style.translate = `0 ${top - item.getBoundingClientRect().top}px`;
  };

  const stop = (event) => {
    controller.abort();
    if (!dragging) {
      return;
    }
    item.classList.remove("dragging");
    item.style.translate = "";
    if (event.type === "pointercancel") {
      showMenu();
      return;
    }
    const order = [...groupList.children].map(({ dataset }) => dataset.group);
    run("reorder the groups", { type: "reorderGroups", windowId, order }, () => {});
  };

  window.addEventListener("pointermove", move, { signal });
  window.addEventListener("pointerup", stop, { signal });
  window.addEventListener("pointercancel", stop, { signal });
}

function confirmDelete(item, group) {
  const tabs = group.tabCount === 1 ? "1 tab" : `${group.tabCount} tabs`;
  const cancel = createButton("action", "Cancel", showMenu);
  const confirm = createButton("action danger", "Delete", () =>
    run("delete this group", { type: "deleteGroup", windowId, group: group.id }, showMenu),
  );
  const actions = createElement("div", "actions");
  actions.append(cancel, confirm);

  const question = createElement("div", "confirm");
  question.append(
    createElement("p", "", `Delete “${group.name}” and close its ${tabs}?`),
    actions,
  );
  item.replaceChildren(question);
  cancel.focus();
}

function showMessage(text) {
  menu.hidden = true;
  message.textContent = text;
  message.hidden = false;
}

async function run(description, request, onDone = () => window.close()) {
  try {
    await browser.runtime.sendMessage(request);
    await onDone();
  } catch (error) {
    console.error(error);
    showMessage(`Could not ${description}. ${error.message}`);
  }
}

async function showMenu() {
  try {
    windowId = (await browser.windows.getCurrent()).id;
    const [containers, state] = await Promise.all([
      browser.contextualIdentities.query({}),
      browser.runtime.sendMessage({ type: "describeWindow", windowId }),
    ]);
    if (containers.length === 0) {
      showMessage("You have no containers yet.");
      return;
    }
    containerList.replaceChildren(
      ...containers.map((container) => createContainer(container, state.container)),
    );
    groupList.replaceChildren(
      ...state.groups.map((group) => createGroup(group, state.currentGroup)),
    );
    ungrouped.replaceChildren(createGroupButton(state.ungrouped, state.currentGroup));
    groupSection.hidden = !state.container;
  } catch (error) {
    console.error(error);
    showMessage(`Could not load your containers. ${error.message}`);
  }
}

newGroupButton.addEventListener("click", () => {
  newGroupButton.hidden = true;
  newGroupForm.hidden = false;
  newGroupName.focus();
});

newGroupForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const name = newGroupName.value.trim();
  if (name) {
    run("add this group", { type: "addGroup", windowId, name });
  }
});

showMenu();
