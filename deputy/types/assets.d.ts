// eve (and Vite in tests) embed `?raw` imports as UTF-8 text.
declare module "*?raw" {
  const text: string;
  export default text;
}
