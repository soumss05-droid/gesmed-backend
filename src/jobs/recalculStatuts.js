// Recalcul quotidien automatique des statuts et des seuils de stock.
// Les seuils dependent de la CMM, qui evolue avec le temps meme sans mouvement
// de stock : on les remet a jour chaque nuit (03h00 UTC = heure de la Mauritanie).
const prisma = require("../config/prisma");
const { recalculerStatutStock } = require("../controllers/stocks.controller");

const HEURE_UTC = 3;

async function recalculerTout() {
  const debut = Date.now();
  const stocks = await prisma.stock.findMany({ select: { produitId: true, etablissementId: true } });
  let ok = 0;
  let echecs = 0;
  for (const s of stocks) {
    try {
      await recalculerStatutStock(s.produitId, s.etablissementId);
      ok++;
    } catch (e) {
      echecs++;
      console.error("Recalcul quotidien : echec pour un stock :", e.message);
    }
  }
  console.log("Recalcul quotidien termine : " + ok + " ligne(s), " + echecs + " echec(s), " + Math.round((Date.now() - debut) / 1000) + " s.");
}

function planifier() {
  const maintenant = new Date();
  const prochain = new Date(Date.UTC(maintenant.getUTCFullYear(), maintenant.getUTCMonth(), maintenant.getUTCDate(), HEURE_UTC, 0, 0));
  if (prochain <= maintenant) prochain.setUTCDate(prochain.getUTCDate() + 1);
  setTimeout(async () => {
    try {
      await recalculerTout();
    } catch (e) {
      console.error("Recalcul quotidien : erreur :", e.message);
    }
    planifier();
  }, prochain.getTime() - maintenant.getTime());
}

function demarrerRecalculQuotidien() {
  planifier();
  console.log("Recalcul quotidien des statuts programme a " + HEURE_UTC + "h00 UTC.");
}

module.exports = { demarrerRecalculQuotidien, recalculerTout };
