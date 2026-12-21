/**
 * The fixture's entry: a page with one button, and the app's code split into a lazily imported
 * chunk. The plugin test builds this app and reads the build, so it stays as small as a real
 * bundle can be: one entry, one lazy chunk, one button.
 */
const button = document.querySelector<HTMLButtonElement>('#go');

button?.addEventListener('click', () => {
  void import('./lazy').then((lazy) => lazy.boom());
});
