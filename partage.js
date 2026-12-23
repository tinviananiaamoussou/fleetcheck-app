"use strict";
/* Partage de véhicules par fichier entre utilisateurs, sans serveur.
   Le propriétaire fait foi pour la fiche ; l'auteur fait foi pour ses ajouts. */
const FleetShare = (() => {
  const JOURNAL = ["maintenances", "issues", "fuel", "inspections", "documents"];
  const ALL = ["vehicles", ...JOURNAL, "garages", "docphotos", "profile"];
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

  async function readAll() {
    const t = (await openDB()).transaction(ALL, "readonly");
    const rows = await Promise.all(ALL.map((n) => reqToPromise(t.objectStore(n).getAll())));
    return Object.fromEntries(ALL.map((n, i) => [n, rows[i]]));
  }
  async function write(fn) {
    const db = await openDB();
    return new Promise((res, rej) => {
      const t = db.transaction(ALL, "readwrite");
      t.oncomplete = () => res();
      t.onabort = t.onerror = () => rej(t.error || new Error("Enregistrement annulé"));
      try { fn((n) => t.objectStore(n)); } catch (e) { t.abort(); rej(e); }
    });
  }
  const meta = async (key) => reqToPromise((await tx("profile", "readonly")).get(key));
  async function me() {
    let d = await meta("device");
    if (!d) { d = { key: "device", id: newId() }; await write((s) => s("profile").put(d)); }
    return { id: d.id, name: (await meta("local"))?.manager || "" };
  }

  /* Mémorise les suppressions pour les transmettre au partage suivant. */
  async function bury(uid) {
    if (!uid) return;
    const g = (await meta("deleted")) || { key: "deleted", uids: [] };
    g.uids.push(uid);
    await write((s) => s("profile").put(g));
  }
  for (const [method, store] of [["deleteFuel", "fuel"], ["deleteDocument", "documents"]]) {
    const original = Data[method].bind(Data);
    Data[method] = async (id) => {
      const rec = await reqToPromise((await tx(store, "readonly")).get(id));
      await original(id);
      await bury(rec?.uid);
    };
  }

  async function makeFile(ids) {
    const who = await me(), db = await readAll();
    const vehicles = db.vehicles.filter((v) => ids.includes(v.id));
    for (const v of vehicles) { v.uid ||= newId(); v.owner ||= who.id; v.ownerName ||= who.name; }
    const out = { app: "fleetcheck-partage", sender: who, date: new Date().toISOString(), vehicles,
      garages: db.garages.filter((g) => ids.includes(g.vehicleId)),
      docphotos: db.docphotos.filter((p) => ids.includes(p.vehicleId)),
      deleted: (await meta("deleted"))?.uids || [] };
    for (const n of JOURNAL) {
      out[n] = db[n].filter((r) => ids.includes(r.vehicleId));
      for (const r of out[n]) { r.uid ||= newId(); r.by ||= who.id; r.byName ||= who.name; }
    }
    await write((s) => ["vehicles", ...JOURNAL].forEach((n) => out[n].forEach((r) => s(n).put(r))));
    // .txt : Chrome refuse le partage direct d'un fichier .json
    const name = `FleetCheck-${who.name.replace(/[^\p{L}\p{N}]+/gu, "-")}-${out.date.slice(0, 10)}.txt`;
    return new File([JSON.stringify(out)], name, { type: "text/plain" });
  }

  /* Un fichier reçu est une donnée non fiable : on neutralise tout code HTML. */
  const clean = (text) => JSON.parse(text, (k, v) => {
    if (typeof v !== "string") return v;
    if (k === "photo") return /^data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+$/.test(v) ? v : "";
    return v.replace(/[<>"]/g, "'");
  });

  async function merge(file) {
    const who = await me(), db = await readAll();
    const gone = new Set((await meta("deleted"))?.uids || []);
    const stats = { added: 0, updated: 0, entries: 0 };
    await write((s) => {
      const theyDeleted = new Set(file.deleted || []);
      for (const n of JOURNAL) for (const r of db[n]) {
        if (r.by === file.sender.id && theyDeleted.has(r.uid)) {
          s(n).delete(r.id);
          if (n === "documents") s("docphotos").delete(r.id);
        }
      }
      for (const inc of file.vehicles) {
        const mine = db.vehicles.find((v) => v.uid === inc.uid);
        const fromOwner = inc.owner === file.sender.id && inc.owner !== who.id;
        const rec = !mine ? { ...inc } : fromOwner ? { ...mine, ...inc } : { ...mine };
        rec.mileage = Math.max(Number(inc.mileage) || 0, Number(mine?.mileage) || 0);
        if (mine) { rec.id = mine.id; stats.updated++; } else { delete rec.id; stats.added++; }
        if (rec.owner !== who.id) rec.receivedAt = file.date;
        const req = s("vehicles").put(rec);
        req.onsuccess = () => {
          const vehicleId = req.result;
          const garage = file.garages.find((g) => g.vehicleId === inc.id);
          if (garage && fromOwner) s("garages").put({ ...garage, vehicleId });
          for (const n of JOURNAL) for (const r of file[n].filter((x) => x.vehicleId === inc.id)) {
            const old = db[n].find((x) => x.uid === r.uid);
            if (gone.has(r.uid)) continue;
            // version locale conservée, sauf envoi par l'auteur ou anomalie résolue
            if (old && !(r.by === file.sender.id || (r.resolved && !old.resolved))) continue;
            const next = { ...r, vehicleId };
            if (old) { next.id = old.id; if (old.resolved && !r.resolved) continue; }
            else { delete next.id; stats.entries++; }
            const p = s(n).put(next);
            const photo = n === "documents" && file.docphotos.find((x) => x.docId === r.id);
            if (photo) p.onsuccess = () => s("docphotos").put({ ...photo, docId: p.result, vehicleId });
          }
        };
      }
    });
    return stats;
  }

  async function openSend() {
    const who = await me(), vehicles = await Data.getVehicles();
    if (!who.name) { toast("Indiquez d'abord votre nom", true); return openProfileModal(); }
    if (!vehicles.length) return toast("Aucun véhicule à partager", true);
    const o = openModal(`<h3>Partager des véhicules</h3>
      <p class="desc">Décochez ceux que vous ne souhaitez pas envoyer.</p>
      ${vehicles.map((v) => `<label class="share-line"><input type="checkbox" value="${v.id}" checked> ${esc(v.brand)} ${esc(v.model)} ${esc(v.plate || "")}</label>`).join("")}
      <button class="btn block" id="sh-go">Préparer le fichier</button>`);
    qs("#sh-go", o).addEventListener("click", async () => {
      const ids = qsa("input:checked", o).map((i) => Number(i.value));
      if (!ids.length) return toast("Choisissez au moins un véhicule", true);
      const file = await makeFile(ids);
      o.remove();
      const canShare = !!navigator.canShare?.({ files: [file] });
      const url = URL.createObjectURL(file);
      // second appui : le partage exige un geste direct de l'utilisateur
      const r = openModal(`<h3>Fichier prêt</h3><p class="desc">Envoyez-le en tant que document. Le destinataire touche « Recevoir » puis le choisit.</p>
        ${canShare ? `<button class="btn block" id="sh-send">Envoyer (WhatsApp…)</button>` : ""}
        <a class="btn ghost block" style="margin-top:.6rem" href="${url}" download="${esc(file.name)}">Enregistrer sur ce téléphone</a>`);
      qs("#sh-send", r)?.addEventListener("click", () => navigator.share({ files: [file] })
        .then(() => r.remove()).catch((e) => { if (e.name !== "AbortError") toast("Envoi impossible : enregistrez le fichier", true); }));
    });
  }

  function openReceive() {
    const input = Object.assign(document.createElement("input"), { type: "file", accept: ".txt,.json,text/plain" });
    input.addEventListener("change", async () => {
      let file;
      try {
        file = clean(await input.files[0].text());
        if (file.app !== "fleetcheck-partage" || !file.sender?.id || ![...JOURNAL, "vehicles", "garages", "docphotos"].every((n) => Array.isArray(file[n]))) throw 0;
      } catch { return toast("Ce n'est pas un fichier de partage FleetCheck", true); }
      const local = await Data.getVehicles();
      const plate = (p) => String(p || "").replace(/\W/g, "").toUpperCase();
      const doubles = file.vehicles.filter((v) => plate(v.plate) && local.some((l) => l.uid !== v.uid && plate(l.plate) === plate(v.plate)));
      const o = openModal(`<h3>Recevoir de ${esc(file.sender.name)}</h3>
        <p class="desc">${file.vehicles.map((v) => esc(`${v.brand} ${v.model} ${v.plate || ""}`)).join("<br>")}</p>
        ${doubles.length ? `<p class="desc" style="color:var(--bad)">Attention : ${doubles.length} immatriculation(s) existent déjà chez vous. Vous auriez des doublons.</p>` : ""}
        <button class="btn block" id="rc-go">Ajouter à ma flotte</button>`);
      qs("#rc-go", o).addEventListener("click", async (e) => {
        e.target.disabled = true;
        try {
          const n = await merge(file);
          o.remove();
          toast(`${n.added} ajouté(s), ${n.updated} actualisé(s), ${n.entries} nouvelle(s) saisie(s)`);
          render();
        } catch (err) { o.remove(); toast("Réception annulée : " + err.message, true); }
      });
    });
    input.click();
  }

  return { openSend, openReceive, me, makeFile };
})();
