// Dà all'app il suo indirizzo (listaspesa-giamp.pages.dev): tutto è servito dal Worker "lista-spesa".
export default { fetch: (request, env) => env.APP.fetch(request) };
