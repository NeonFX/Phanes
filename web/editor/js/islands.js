// Fronteira entre a interface legada (DOM imperativo) e as ilhas React.
//
// Regras do contrato:
//  - Uma ilha é dona exclusiva do elemento hospedeiro que recebe; nenhum módulo legado escreve dentro dele.
//  - O módulo legado obtém o hospedeiro com `islandHost(nome, props)` e pode movê-lo/anexá-lo no DOM
//    (o React continua montado enquanto o nó existir), mas nunca o esvazia nem consulta seus filhos.
//  - Se o pacote React não carregou (build ausente, erro), `hasIsland` devolve false e o módulo legado
//    usa sua implementação original — a interface nunca fica sem o painel.
const registry = new Map();
const hosts = new Map();

export function registerIsland(name, mount) {
  registry.set(name, mount);
}

export function hasIsland(name) {
  return registry.has(name);
}

/** Hospedeiro persistente da ilha. `props` atualiza a ilha já montada. */
export function islandHost(name, props = {}) {
  const mount = registry.get(name);
  if (!mount) return null;
  let entry = hosts.get(name);
  if (!entry) {
    const el = document.createElement('div');
    el.className = `island island-${name}`;
    el.dataset.reactOwned = name;
    const handle = mount(el, props);
    entry = { el, handle };
    hosts.set(name, entry);
  } else {
    entry.handle?.update?.(props);
  }
  return entry.el;
}

export const registeredIslands = () => [...registry.keys()];
