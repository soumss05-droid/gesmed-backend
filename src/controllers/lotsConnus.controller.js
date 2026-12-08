const prisma = require("../config/prisma");

// GET /stocks/lots-connus?q=...
// Suggestions de numeros de lot deja connus dans le systeme (saisie assistee).
// Ne renvoie ni quantites ni etablissements : numero, produit, peremption.
async function lotsConnus(req, res) {
  try {
    const q = String(req.query.q || "").trim().replace(/\s+/g, " ");
    if (q.length < 2) return res.json([]);
    const lots = await prisma.lot.findMany({
      where: { numeroLot: { contains: q, mode: "insensitive" } },
      select: {
        numeroLot: true,
        datePeremption: true,
        produitId: true,
        produit: { select: { id: true, nom: true } },
      },
      orderBy: { numeroLot: "asc" },
      take: 300,
    });
    const majQ = q.toUpperCase();
    const vus = new Set();
    const resultat = [];
    for (const l of lots) {
      const cle = String(l.numeroLot).toUpperCase() + "|" + l.produitId;
      if (vus.has(cle)) continue;
      vus.add(cle);
      resultat.push({
        numeroLot: l.numeroLot,
        datePeremption: new Date(l.datePeremption).toISOString().slice(0, 10),
        produitId: l.produitId,
        produitNom: l.produit ? l.produit.nom : "",
      });
    }
    resultat.sort((a, b) => {
      const pa = a.numeroLot.toUpperCase().startsWith(majQ) ? 0 : 1;
      const pb = b.numeroLot.toUpperCase().startsWith(majQ) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      return a.numeroLot.localeCompare(b.numeroLot);
    });
    return res.json(resultat.slice(0, 10));
  } catch (erreur) {
    return res.status(500).json({ erreur: "Impossible de charger les suggestions de lots." });
  }
}

module.exports = { lotsConnus };
