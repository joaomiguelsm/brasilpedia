// No site público não há macro de campos do SDK; os inputs usam os limites
// escritos na interface e o Worker valida tudo de novo no servidor.
// Um Proxy que devolve {} para qualquer caminho mantém {...FIELDS.x.y} válido.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const empty: any = new Proxy({}, { get: () => empty });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function actionFields(): any {
  return empty;
}
