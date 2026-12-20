/* ════════════════════════════════════════════════════════════════════════════
   25-prog-eti-sb-v1.js — _PROG_ETI_SB_V1 (20-dic-2026, paso previo al retiro de Firestore)
   Las programaciones de la Programacion ETI (coleccion programaciones_eti) pasan a leerse y guardarse en SUPABASE
   desde Evaluacion ETI, igual que ya lo hace Capacitaciones ETI (eti-fs-shim.js):
     · progEtiCol(fbdb) devuelve un objeto que se usa EXACTAMENTE como fbdb.collection('programaciones_eti')
       (get, where(...).get, onSnapshot, doc(id).update/set/get, add), pero trabaja con /api/eti/consultar|escribir.
     · Cada escritura se copia tambien a Firestore en segundo plano (respaldo): mientras la copia automatica
       eti-sync (Firestore -> Supabase) siga encendida, eso evita que una version vieja de Firestore pise la nueva.
     · Si no hay sesion, o Supabase no responde, se usa Firestore como antes (y se anota en Supabase con
       sistema 'firestore-ev', igual que 'firestore-cap' en Capacitaciones, para medir cuando ya no se usa).
     · Las escuchas en vivo (onSnapshot) se emulan leyendo Supabase cada 30 s y al instante despues de cada escritura.
     · El servidor aplica la regla de sedes (Piura / Olmos) al leer.
   Volver atras en 1 segundo (sin publicar nada): localStorage.eti_prog_motor = 'firestore' y recargar.
   Herramienta (F12): progEtiSB.estado()
   ════════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';
  if (window.progEtiCol) return;
  var API = 'https://exdjzbfinppzatjyimxn.supabase.co/functions/v1/api/', REG = '?forceFunctionRegion=sa-east-1';
  var COL = 'programaciones_eti', POLL_MS = 30000;
  var est = { motor: 'supabase', lecturas: 0, escrituras: 0, respaldos: 0, erroresRespaldo: 0, usosFirestore: 0, ultimoError: '' };
  function apagado() { try { return localStorage.getItem('eti_prog_motor') === 'firestore'; } catch (e) { return false; } }
  function token() { try { return sessionStorage.getItem('eti_token') || ''; } catch (e) { return ''; } }
  function usable() { return !apagado() && !!token(); }
  function post(ruta, cuerpo) {
    return fetch(API + ruta + REG, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() }, body: JSON.stringify(cuerpo) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok || !j || j.success !== true) throw new Error((j && j.error) || ('HTTP ' + r.status)); return j; }); });
  }
  var anotados = {};
  function usoFirestore(motivo) {   /* cada vez que todavia se usa Firestore: se anota UNA vez por motivo en cada pestana */
    est.usosFirestore++;
    try {
      if (anotados[motivo] || !token()) return; anotados[motivo] = 1;
      fetch(API + 'actividad/ingreso' + REG, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ sistema: 'firestore-ev', modulo: (motivo + ':' + COL).slice(0, 80) }) }).catch(function () {});
    } catch (e) {}
  }
  function idNuevo(real) {
    try { if (real && real.collection) return real.collection(COL).doc().id; } catch (e) {}
    var A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', s = '', r = new Uint8Array(20); crypto.getRandomValues(r);
    for (var i = 0; i < 20; i++) s += A[r[i] % A.length]; return s;
  }
  function limpio(o) { return JSON.parse(JSON.stringify(o == null ? {} : o)); }
  /* instantanea con la misma forma que la de Firestore (docs, forEach, size, empty; doc.id, doc.data(), doc.exists) */
  function snapDe(filas) {
    var docs = filas.map(function (f) { var d = f.datos || {}; return { id: String(f.id), exists: true, data: function () { return limpio(d); } }; });
    return { docs: docs, size: docs.length, empty: !docs.length, forEach: function (cb) { docs.forEach(cb); } };
  }
  function leer() {
    est.lecturas++;
    return post('eti/consultar', { col: COL, filtros: [], limite: 20000 }).then(function (j) { return Array.isArray(j.docs) ? j.docs : []; });
  }
  function filtrar(filas, w) {
    return !w ? filas : filas.filter(function (f) { var v = (f.datos || {})[w[0]]; return w[1] === '==' ? v === w[2] : true; });
  }
  /* escuchas activas: se refrescan cada 30 s y al instante tras cada escritura propia */
  var escuchas = [];
  function refrescarEscuchas() { escuchas.forEach(function (e) { e.tick(); }); }
  function copiaFirestore(real, fn) {   /* respaldo en segundo plano: nunca bloquea ni muestra errores */
    try { if (!real || !real.collection) return; Promise.resolve(fn(real.collection(COL))).then(function () { est.respaldos++; }, function (e) { est.erroresRespaldo++; est.ultimoError = 'respaldo: ' + (e && e.message || e); }); }
    catch (e) { est.erroresRespaldo++; }
  }
  function escribir(op) {
    est.escrituras++;
    return post('eti/escribir', { ops: [Object.assign({ col: COL, origen: 'evaluaciones' }, op)] }).then(function (j) { setTimeout(refrescarEscuchas, 300); return j; });
  }

  function consulta(real, w) {
    var fsRef = function () { var r = real.collection(COL); return w ? r.where(w[0], w[1], w[2]) : r; };
    return {
      get: function () {
        if (!usable()) { usoFirestore('sin-sesion:leer'); return fsRef().get(); }
        return leer().then(function (f) { return snapDe(filtrar(f, w)); }, function (e) {
          est.ultimoError = e.message; usoFirestore('caida:leer'); return fsRef().get();
        });
      },
      onSnapshot: function (cb, errCb) {
        if (!usable()) { usoFirestore('sin-sesion:escuchar'); return fsRef().onSnapshot(cb, errCb); }
        var vivo = true, firma = null, fsUnsub = null, t = null, e1 = { tick: function () {
          if (!vivo || fsUnsub) return;
          leer().then(function (f) {
            if (!vivo || fsUnsub) return;
            var g = filtrar(f, w), s = JSON.stringify(g);
            if (s !== firma) { firma = s; try { cb(snapDe(g)); } catch (x) { console.error(x); } }
          }, function (e) {
            est.ultimoError = e.message;
            if (firma === null && vivo && !fsUnsub) { usoFirestore('caida:escuchar'); fsUnsub = fsRef().onSnapshot(cb, errCb); }   /* sin primera lectura: como antes */
          });
        } };
        escuchas.push(e1); e1.tick(); t = setInterval(e1.tick, POLL_MS);
        return function () { vivo = false; clearInterval(t); escuchas = escuchas.filter(function (x) { return x !== e1; }); if (fsUnsub) try { fsUnsub(); } catch (e) {} };
      }
    };
  }

  window.progEtiCol = function (real) {
    if (!real || !real.collection) return real && real.collection ? real.collection(COL) : null;
    if (apagado()) return real.collection(COL);
    var base = consulta(real, null);
    return {
      __progEtiSB: true,
      get: base.get,
      onSnapshot: base.onSnapshot,
      where: function (campo, op, valor) { return consulta(real, [campo, op, valor]); },
      doc: function (id) {
        id = String(id == null ? idNuevo(real) : id);
        var fsDoc = function () { return real.collection(COL).doc(id); };
        return {
          id: id,
          get: function () {
            if (!usable()) { usoFirestore('sin-sesion:leer'); return fsDoc().get(); }
            return post('eti/doc', { col: COL, id: id }).then(function (j) { return { id: id, exists: !!j.existe, data: function () { return limpio(j.datos || {}); } }; },
              function () { usoFirestore('caida:leer'); return fsDoc().get(); });
          },
          update: function (cambios) {
            if (!usable()) { usoFirestore('sin-sesion:escribir'); return fsDoc().update(cambios); }
            var c = limpio(cambios);
            return escribir({ id: id, op: 'update', datos: c }).then(function () { copiaFirestore(real, function (r) { return r.doc(id).set(c, { merge: true }); }); },
              function (e) { est.ultimoError = e.message; usoFirestore('caida:escribir'); return fsDoc().update(cambios); });
          },
          set: function (datos, opc) {
            if (!usable()) { usoFirestore('sin-sesion:escribir'); return fsDoc().set(datos, opc); }
            var d = limpio(datos), merge = !!(opc && opc.merge);
            return escribir({ id: id, op: 'set', datos: d, merge: merge }).then(function () { copiaFirestore(real, function (r) { return r.doc(id).set(d, merge ? { merge: true } : undefined); }); },
              function (e) { est.ultimoError = e.message; usoFirestore('caida:escribir'); return fsDoc().set(datos, opc); });
          }
        };
      },
      add: function (datos) {
        if (!usable()) { usoFirestore('sin-sesion:escribir'); return real.collection(COL).add(datos); }
        var id = idNuevo(real), d = limpio(datos);
        return escribir({ id: id, op: 'set', datos: d }).then(function () { copiaFirestore(real, function (r) { return r.doc(id).set(d); }); return { id: id }; },
          function (e) { est.ultimoError = e.message; usoFirestore('caida:escribir'); return real.collection(COL).add(datos); });
      }
    };
  };
  /* lectura simple (lista de objetos) para quien no usa la forma de Firestore; null si no se pudo */
  window.progEtiSB = {
    version: 1,
    listar: function () { if (!usable()) return Promise.resolve(null); return leer().then(function (f) { return f.map(function (x) { return Object.assign({}, x.datos || {}, { id: String(x.id) }); }); }, function (e) { est.ultimoError = e.message; return null; }); },
    estado: function () { return Object.assign({}, est, { motor: apagado() ? 'firestore' : (token() ? 'supabase' : 'firestore (sin sesion)'), escuchas: escuchas.length }); },
    _usoFirestore: usoFirestore
  };
})();
