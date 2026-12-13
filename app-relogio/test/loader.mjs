// Faz os módulos do relógio rodarem no Node: "@zos/storage" vira um armazenamento em memória
// e imports "./x.js" continuam apontando para os arquivos reais.
export async function resolve(spec, ctx, next) {
  if (spec === '@zos/storage') return { url: new URL('./zos-storage.mjs', import.meta.url).href, shortCircuit: true };
  return next(spec, ctx);
}
