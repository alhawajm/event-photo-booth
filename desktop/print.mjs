window.preparePage = async (source) => {
  const page = document.querySelector("#page");
  page.src = source;
  await page.decode();
};