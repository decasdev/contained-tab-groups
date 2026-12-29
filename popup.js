const list = document.getElementById("containers");
const message = document.getElementById("message");

function createItem(container) {
  const icon = document.createElement("span");
  icon.className = "icon";
  icon.style.backgroundColor = container.colorCode;
  icon.style.maskImage = `url("${container.iconUrl}")`;

  const name = document.createElement("span");
  name.className = "name";
  name.textContent = container.name;

  const button = document.createElement("button");
  button.type = "button";
  button.className = "container";
  button.append(icon, name);
  button.addEventListener("click", () => openContainer(container.cookieStoreId));

  const item = document.createElement("li");
  item.append(button);
  return item;
}

async function openContainer(container) {
  try {
    await browser.runtime.sendMessage({ type: "openContainer", container });
    window.close();
  } catch (error) {
    console.error(error);
    showMessage(`Could not open this container. ${error.message}`);
  }
}

function showMessage(text) {
  list.hidden = true;
  message.textContent = text;
  message.hidden = false;
}

async function showContainers() {
  try {
    const containers = await browser.contextualIdentities.query({});
    if (containers.length === 0) {
      showMessage("You have no containers yet.");
      return;
    }
    list.replaceChildren(...containers.map(createItem));
  } catch (error) {
    console.error(error);
    showMessage("Could not load your containers.");
  }
}

showContainers();
