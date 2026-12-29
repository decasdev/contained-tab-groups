const params = new URLSearchParams(location.search);
const text = document.getElementById("text");

document.title = params.get("name");
text.textContent = `“${params.get("name")}” is open in another window`;

document.getElementById("show").addEventListener("click", async () => {
  try {
    const { id: windowId } = await browser.windows.getCurrent();
    await browser.runtime.sendMessage({ type: "showGroup", windowId, group: params.get("group") });
  } catch (error) {
    console.error(error);
    text.textContent = `Could not show this group. ${error.message}`;
  }
});
