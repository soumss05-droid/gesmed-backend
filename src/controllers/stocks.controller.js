const { idsDispensationsAnnulees } = require("./dispensationsAnnulees.helper");
const prisma = require("../config/prisma");

// Construit, à partir d'une liste de lots déjà triée en FEFO (date de
// péremption croissante), une map clé -> {numeroLot, datePeremption} ne
// gardant que le PREMIER lot rencontré pour chaque clé : c'est donc le
// prochain lot à utiliser (celui qui périme le plus tôt) pour ce produit
// (ou ce couple établissement+produit). Un produit peut avoir plusieurs
// lots en stock ; on n'affiche ici que celui que la logique FEFO sortira
// en premier, pour rester cohérent avec le reste du système.
function prochainLotParCle(lotsTries, cleDe) {
  const map = {};
  for (const lot of lotsTries) {
    const cle = cleDe(lot);
    if (!map[cle]) {
      map[cle] = { numeroLot: lot.numeroLot, datePeremption: lot.datePeremption };
    }
  }
  return map;
}

function calculerStatut(quantite, seuilMin, seuilMax) {
  if (quantite <= 0) return "RUPTURE";
  if (quantite < seuilMin) return "SOUS_SEUIL";
  if (quantite > seuilMax) return "SURSTOCK";
  return "NORMAL";
}

// Coefficients utilisés pour calculer dynamiquement les seuils min/max de
// chaque établissement à partir de sa consommation réelle : CMM (dispensation
// aux patients) pour une formation sanitaire, DMM propre (sorties BL vers le
// niveau du dessous) pour les niveaux qui redistribuent. Ajustables selon la
// politique nationale de stock de sécurité — la formation sanitaire garde ici
// exactement les mêmes valeurs qu'avant (0.5 mois / 3 mois).
const COEFFICIENTS_SEUILS = {
  FORMATION_SANITAIRE: { min: 1, max: 3 },
  GAS_MOUGHATAA: { min: 1, max: 3 },
  GAS_DRS: { min: 2, max: 6 },
  CAMEC: { min: 3, max: 12 },
};

// Recalcule et enregistre le statut d'un stock à partir de sa quantité
// actuelle et de ses seuils — à appeler systématiquement après TOUT
// changement de quantiteTotale, pour que le statut ne reste jamais figé sur
// une ancienne valeur (ex. "RUPTURE" qui persiste après une rentrée).
//
// Pour tout établissement détenant un stock physique (formation sanitaire,
// GAS Moughataa, GAS DRS, CAMEC), les seuils eux-mêmes sont aussi recalculés
// dynamiquement à partir de sa propre consommation (CMM pour la dispensation,
// DMM propre pour les niveaux qui redistribuent) — bien plus pertinent qu'un
// seuil générique identique partout. Tant qu'aucun historique de sortie
// n'existe encore pour ce produit à ce niveau (produit tout juste introduit
// dans le réseau), on ne peut pas juger d'un éventuel surstock : seule une
// vraie rupture (quantité nulle) est signalée, le reste est classé "NORMAL"
// en attendant d'avoir assez de recul.
async function recalculerStatutStock(produitId, etablissementId) {
  const stock = await prisma.stock.findUnique({
    where: { produitId_etablissementId: { produitId, etablissementId } },
  });
  if (!stock) return null;

  const etablissement = await prisma.etablissement.findUnique({
    where: { id: etablissementId },
    select: { type: true },
  });

  // Stock utilisable = stock global moins les lots perimes (qui restent comptes
  // dans le stock global jusqu'a leur destruction mais ne sont plus utilisables).
  const perimes = await prisma.lot.aggregate({
    _sum: { quantite: true },
    where: { produitId, etablissementId, quantite: { gt: 0 }, datePeremption: { lt: new Date() } },
  });
  const quantiteUtilisable = Math.max(0, stock.quantiteTotale - (perimes._sum.quantite || 0));

  const coefficients = etablissement?.type ? COEFFICIENTS_SEUILS[etablissement.type] : null;

  let seuilMin = stock.seuilMin;
  let seuilMax = stock.seuilMax;
  let statut;

  if (coefficients) {
    const referenceType = etablissement.type === "FORMATION_SANITAIRE" ? "DISPENSATION" : "BL";
    const cmmMap = await cmmParProduit(etablissementId, referenceType);
    const cmm = cmmMap[produitId] || 0;

    if (cmm > 0) {
      seuilMin = Math.round(cmm * coefficients.min);
      seuilMax = Math.round(cmm * coefficients.max);
      statut = calculerStatut(quantiteUtilisable, seuilMin, seuilMax);
    } else {
      statut = quantiteUtilisable <= 0 ? "RUPTURE" : "NORMAL";
    }
  } else {
    statut = calculerStatut(quantiteUtilisable, seuilMin, seuilMax);
  }

  if (statut === stock.statut && seuilMin === stock.seuilMin && seuilMax === stock.seuilMax) return stock;
  return prisma.stock.update({
    where: { produitId_etablissementId: { produitId, etablissementId } },
    data: {
      seuilMin,
      seuilMax,
      statut,
      // Un vrai changement de statut ouvre un nouvel "épisode" : une
      // justification antérieure à cet instant ne le couvre plus et devra
      // être redemandée si ce nouvel épisode est une rupture/surstock.
      ...(statut !== stock.statut ? { derniereMajStatut: new Date() } : {}),
    },
  });
}

// Statuts pour lesquels une justification du gestionnaire est obligatoire.
// SOUS_SEUIL est volontairement exclu : c'est un signal d'alerte précoce,
// pas encore une situation anormale à justifier.
const STATUTS_JUSTIFICATION_OBLIGATOIRE = ["RUPTURE", "SURSTOCK"];

// Pour un établissement donné, renvoie les produits actuellement en
// rupture/surstock qui n'ont pas (encore) de justification couvrant
// l'épisode en cours (c-à-d. une justification enregistrée après le dernier
// changement de statut détecté par recalculerStatutStock).
async function produitsNonJustifies(etablissementId) {
  const stocks = await prisma.stock.findMany({
    where: { etablissementId, statut: { in: STATUTS_JUSTIFICATION_OBLIGATOIRE } },
    include: { produit: true },
  });
  if (stocks.length === 0) return [];

  const produitIds = stocks.map((s) => s.produitId);
  const justifications = await prisma.justificationStock.findMany({
    where: { etablissementId, produitId: { in: produitIds } },
    orderBy: { dateCreation: "desc" },
  });
  const derniereParProduit = {};
  for (const j of justifications) {
    if (!derniereParProduit[j.produitId]) derniereParProduit[j.produitId] = j; // déjà triées, la plus récente d'abord
  }

  return stocks
    .filter((stock) => {
      const derniere = derniereParProduit[stock.produitId];
      const justifieEpisodeActuel =
        derniere && (!stock.derniereMajStatut || derniere.dateCreation >= stock.derniereMajStatut);
      return !justifieEpisodeActuel;
    })
    .map((stock) => ({
      produitId: stock.produitId,
      produit: stock.produit.nom,
      statut: stock.statut,
      quantiteTotale: stock.quantiteTotale,
    }));
}

// Regroupe, pour une liste d'établissements, la justification la plus
// récente par couple établissement+produit — utilisée par stockReseau() pour
// afficher aux autres niveaux (DRS, national...) pourquoi un produit est en
// rupture/surstock quelque part dans le réseau, en lecture seule.
async function derniereJustificationParCle(etablissementIds) {
  if (etablissementIds.length === 0) return {};
  const justifications = await prisma.justificationStock.findMany({
    where: { etablissementId: { in: etablissementIds } },
    orderBy: { dateCreation: "desc" },
    include: { utilisateur: { select: { nomComplet: true } } },
  });
  const map = {};
  for (const j of justifications) {
    const cle = `${j.etablissementId}_${j.produitId}`;
    if (!map[cle]) map[cle] = j; // déjà triées, la plus récente d'abord
  }
  return map;
}

// Détermine si la justification trouvée pour un stock couvre encore
// l'épisode de rupture/surstock en cours (et non un épisode précédent déjà
// résolu depuis).
function justificationValidePour(stock, justification) {
  if (!justification) return null;
  const couvreEpisodeActuel = !stock.derniereMajStatut || justification.dateCreation >= stock.derniereMajStatut;
  return couvreEpisodeActuel ? justification : null;
}

// POST /stocks/justification
// Body : { produitId, texte }
// Seul le gestionnaire de l'établissement concerné (déduit de sa session)
// peut justifier son propre stock, et uniquement s'il est actuellement en
// rupture ou en surstock.
async function justifierStock(req, res) {
  const { etablissementId, utilisateurId } = req.utilisateur;
  const { produitId, texte } = req.body;

  if (!produitId || !texte || !texte.trim()) {
    return res.status(400).json({ erreur: "Produit et texte de la justification sont requis." });
  }

  const stock = await prisma.stock.findUnique({
    where: { produitId_etablissementId: { produitId, etablissementId } },
  });
  if (!stock) {
    return res.status(404).json({ erreur: "Stock introuvable pour ce produit à ton établissement." });
  }
  if (!STATUTS_JUSTIFICATION_OBLIGATOIRE.includes(stock.statut)) {
    return res.status(400).json({ erreur: "Une justification n'est requise qu'en cas de rupture ou de surstock." });
  }

  const justification = await prisma.justificationStock.create({
    data: {
      produitId,
      etablissementId,
      statut: stock.statut,
      texte: texte.trim(),
      utilisateurId,
    },
  });

  return res.status(201).json(justification);
}

// GET /stocks/justifications-requises
// Liste, pour l'établissement de l'utilisateur connecté, les produits en
// rupture/surstock qui attendent encore une justification pour l'épisode en
// cours — à utiliser pour afficher un bandeau d'alerte bloquant côté client.
async function justificationsRequises(req, res) {
  // justification : ADMIN/AUDITEUR exemptes (ils ne gerent aucun etablissement).
  if (req.utilisateur.role === "ADMIN" || req.utilisateur.role === "AUDITEUR") {
    return res.json([]);
  }
  const { etablissementId } = req.utilisateur;
  const resultat = await produitsNonJustifies(etablissementId);
  return res.json(resultat);
}

// GET /stocks/justification/:produitId
// Historique daté complet des justifications pour un produit, à
// l'établissement de l'utilisateur connecté.
async function historiqueJustifications(req, res) {
  const { etablissementId } = req.utilisateur;
  const { produitId } = req.params;

  const historique = await prisma.justificationStock.findMany({
    where: { produitId, etablissementId },
    orderBy: { dateCreation: "desc" },
    include: { utilisateur: { select: { nomComplet: true } } },
  });

  return res.json(
    historique.map((j) => ({
      id: j.id,
      statut: j.statut,
      texte: j.texte,
      auteur: j.utilisateur?.nomComplet || null,
      date: j.dateCreation,
    }))
  );
}

// Crée un lot chez le destinataire d'une réception (réplique du lot
// d'origine expédié) — ou, s'il existe déjà un lot avec ce même numéro chez
// cet établissement (cas fréquent : un même lot source livré à plusieurs
// reprises au même destinataire), augmente simplement sa quantité au lieu
// d'en créer un doublon, ce qui violerait la règle d'unicité (un numéro de
// lot est unique par établissement, sa péremption invariante). Sans cette
// vérification, la deuxième réception d'un même lot échouait avec une
// erreur de contrainte non gérée.
// Regles de saisie des numeros de lot (saisie utilisateur).
// normaliser : nettoie les espaces et met en majuscules.
// verifierPeremption : refuse une date differente pour un lot deja connu.
// La recherche du lot existant ignore la casse.
function normaliserNumeroLot(valeur) {
  return String(valeur === undefined || valeur === null ? "" : valeur).trim().replace(/\s+/g, " ").toUpperCase();
}

function jourLot(date) {
  const p = new Date(date).toISOString().slice(0, 10).split("-");
  return p[2] + "/" + p[1] + "/" + p[0];
}

async function creerOuIncrementerLot(params) {
  const { etablissementId, produitId, datePeremption, normaliser, verifierPeremption } = params;
  let numeroLot = params.numeroLot;
  if (normaliser) numeroLot = normaliserNumeroLot(numeroLot);
  if (numeroLot) {
    const connu = await prisma.lot.findFirst({
      where: { etablissementId, numeroLot: { equals: numeroLot, mode: "insensitive" } },
    });
    if (connu) {
      if (verifierPeremption && connu.produitId === produitId && datePeremption && !isNaN(new Date(datePeremption).getTime())) {
        if (jourLot(connu.datePeremption) !== jourLot(datePeremption)) {
          throw new Error("Le lot \"" + connu.numeroLot + "\" est d\u00e9j\u00e0 enregistr\u00e9 avec la date de p\u00e9remption " + jourLot(connu.datePeremption) + ". Une date diff\u00e9rente (" + jourLot(datePeremption) + ") n'est pas accept\u00e9e : v\u00e9rifiez le num\u00e9ro de lot ou la date.");
        }
      }
      numeroLot = connu.numeroLot;
    }
  }
  return creerOuIncrementerLotBrut({ ...params, numeroLot });
}

async function creerOuIncrementerLotBrut({ produitId, etablissementId, numeroLot, datePeremption, quantite, fournisseur, prixUnitaire, note, dateReception }) {
  const lotExistant = await prisma.lot.findUnique({
    where: { etablissementId_numeroLot: { etablissementId, numeroLot } },
  });

  if (lotExistant) {
    if (lotExistant.produitId !== produitId) {
      throw new Error(
        `Le numéro de lot "${numeroLot}" est déjà utilisé pour un autre produit à cet établissement.`
      );
    }
    return prisma.lot.update({
      where: { id: lotExistant.id },
      data: { quantite: { increment: quantite } },
    });
  }

  return prisma.lot.create({
    data: {
      produitId,
      etablissementId,
      numeroLot,
      datePeremption,
      quantite,
      ...(fournisseur !== undefined ? { fournisseur } : {}),
      ...(prixUnitaire !== undefined ? { prixUnitaire } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(dateReception !== undefined ? { dateReception } : {}),
    },
  });
}

// GET /stocks
// Retourne les stocks de l'établissement connecté, avec les lots associés
// triés en FEFO (date de péremption la plus proche en premier).
async function listerStocks(req, res) {
  const { etablissementId } = req.utilisateur;
  const stocks = await prisma.stock.findMany({
    where: { etablissementId },
    include: { produit: true },
  });

  const stocksAvecLots = await Promise.all(
    stocks.map(async (stock) => {
      const lots = await prisma.lot.findMany({
        where: { produitId: stock.produitId, etablissementId, quantite: { gt: 0 } },
        orderBy: { datePeremption: "asc" }, // FEFO
      });
      return {
        produitId: stock.produitId,
        produit: stock.produit.nom,
        quantiteTotale: stock.quantiteTotale,
        seuilMin: stock.seuilMin,
        seuilMax: stock.seuilMax,
        statut: stock.statut,
        lots: lots.map((l) => ({
          id: l.id,
          numeroLot: l.numeroLot,
          datePeremption: l.datePeremption,
          quantite: l.quantite,
        })),
      };
    })
  );

  return res.json(stocksAvecLots);
}

// Fonction utilitaire réutilisable par les autres lots (réquisitions, réception)
// pour sélectionner le lot à sortir en priorité selon la logique FEFO.
async function selectionnerLotFEFO(produitId, etablissementId, quantiteNecessaire, dejaPrisParLot) {
  const lots = await prisma.lot.findMany({
    where: { produitId, etablissementId, quantite: { gt: 0 } },
    orderBy: { datePeremption: "asc" },
  });

  const lotsChoisis = [];
  let restant = quantiteNecessaire;
  for (const lot of lots) {
    if (restant <= 0) break;
    const dejaPris = (dejaPrisParLot && dejaPrisParLot.get(lot.id)) || 0;
    const disponibleLot = lot.quantite - dejaPris;
    if (disponibleLot <= 0) continue;
    const quantitePrise = Math.min(disponibleLot, restant);
    lotsChoisis.push({ lotId: lot.id, quantite: quantitePrise });
    restant -= quantitePrise;
  }

  return { lotsChoisis, quantiteNonCouverte: restant };
}

async function stockReseau(req, res) {
  const { etablissementId, role } = req.utilisateur;
  const etablissement = await prisma.etablissement.findUnique({ where: { id: etablissementId } });

  if (role === "GESTIONNAIRE_CAMEC") {
    const toutesLesDrs = await prisma.drs.findMany({ orderBy: { nom: "asc" } });
    const resultatCamec = [];

    const stocksCamec = await prisma.stock.findMany({
      where: { etablissementId },
      include: { produit: true },
    });
    const maintenant = new Date();
    const lotsPerimesCamec = await prisma.lot.findMany({
      where: { etablissementId, quantite: { gt: 0 }, datePeremption: { lt: maintenant } },
      include: { produit: true },
    });
    const lotsDisponiblesCamec = await prisma.lot.findMany({
      where: { etablissementId, quantite: { gt: 0 } },
      orderBy: { datePeremption: "asc" }, // FEFO
    });
    const prochainLotCamec = prochainLotParCle(lotsDisponiblesCamec.filter((l) => l.datePeremption >= maintenant), (l) => l.produitId);
    // Quantite perimee par produit (lots perimes encore en stock).
    const perimeCamec = {};
    for (const l of lotsPerimesCamec) {
      perimeCamec[l.produitId] = (perimeCamec[l.produitId] || 0) + l.quantite;
    }
    const justifCamec = await derniereJustificationParCle([etablissementId]);
    resultatCamec.push({
      etablissementId,
      etablissementNom: etablissement.nom,
      type: "CAMEC",
      regionNom: null,
      moughataaNom: null,
      stocks: stocksCamec.map((s) => {
        const justif = justificationValidePour(s, justifCamec[`${etablissementId}_${s.produitId}`]);
        return {
          produitId: s.produitId,
          produit: s.produit.nom,
          quantiteTotale: Math.max(0, s.quantiteTotale - (perimeCamec[s.produitId] || 0)), // stock UTILISABLE (hors lots perimes)
          quantiteGlobale: s.quantiteTotale,
          quantitePerimee: perimeCamec[s.produitId] || 0,
          statut: s.statut,
          seuilMin: s.seuilMin,
          seuilMax: s.seuilMax,
          numeroLot: prochainLotCamec[s.produitId]?.numeroLot || null,
          datePeremption: prochainLotCamec[s.produitId]?.datePeremption || null,
          justificationRequise: STATUTS_JUSTIFICATION_OBLIGATOIRE.includes(s.statut) && !justif,
          derniereJustification: justif
            ? { texte: justif.texte, auteur: justif.utilisateur?.nomComplet || null, date: justif.dateCreation }
            : null,
        };
      }),
      lotsPerimes: lotsPerimesCamec.map((l) => ({
        id: l.id,
        produit: l.produit.nom,
        numeroLot: l.numeroLot,
        datePeremption: l.datePeremption,
        quantite: l.quantite,
      })),
    });

    for (const drs of toutesLesDrs) {
      const moughataasRegion = await prisma.moughataa.findMany({ where: { drsId: drs.id }, select: { id: true } });
      const moughataaIds = moughataasRegion.map((m) => m.id);
      const etabsRegion = await prisma.etablissement.findMany({
        where: {
          OR: [
            { type: "GAS_DRS", drsId: drs.id },
            { type: "GAS_MOUGHATAA", drsId: drs.id },
            { type: "FORMATION_SANITAIRE", moughataaId: { in: moughataaIds } },
          ],
        },
        select: { id: true },
      });
      const etabRegionIds = etabsRegion.map((e) => e.id);
      if (etabRegionIds.length === 0) continue;

      const stocksRegion = await prisma.stock.findMany({
        where: { etablissementId: { in: etabRegionIds } },
        include: { produit: true },
      });
      const lotsPerimesRegion = await prisma.lot.findMany({
        where: { etablissementId: { in: etabRegionIds }, quantite: { gt: 0 }, datePeremption: { lt: maintenant } },
        include: { produit: true },
      });
      const lotsDisponiblesRegion = await prisma.lot.findMany({
        where: { etablissementId: { in: etabRegionIds }, quantite: { gt: 0 } },
        orderBy: { datePeremption: "asc" }, // FEFO
      });
      // Vue agrégée sur plusieurs établissements de la région : le "prochain
      // lot" affiché par produit est celui qui périme le plus tôt tous
      // établissements confondus, cohérent avec un total de quantité agrégé.
      const prochainLotRegion = prochainLotParCle(lotsDisponiblesRegion, (l) => l.produitId);

      const totauxParProduit = {};
      for (const s of stocksRegion) {
        if (!totauxParProduit[s.produitId]) totauxParProduit[s.produitId] = { produit: s.produit.nom, quantiteTotale: 0 };
        totauxParProduit[s.produitId].quantiteTotale += s.quantiteTotale;
      }

      resultatCamec.push({
        etablissementId: drs.id,
        etablissementNom: drs.nom,
        type: "GAS_DRS",
        regionNom: drs.nom,
        moughataaNom: null,
        stocks: Object.entries(totauxParProduit).map(([produitId, v]) => ({
          produitId,
          produit: v.produit,
          quantiteTotale: v.quantiteTotale,
          statut: null,
          numeroLot: prochainLotRegion[produitId]?.numeroLot || null,
          datePeremption: prochainLotRegion[produitId]?.datePeremption || null,
        })),
        lotsPerimes: lotsPerimesRegion.map((l) => ({
          id: l.id,
          produit: l.produit.nom,
          numeroLot: l.numeroLot,
          datePeremption: l.datePeremption,
          quantite: l.quantite,
        })),
      });
    }

    return res.json(resultatCamec);
  }

  let etablissementsCibles = [];
  const inclureHierarchie = { moughataa: { include: { drs: true } }, drs: true };

  if (role === "ADMIN" || role === "AUDITEUR") {
    etablissementsCibles = await prisma.etablissement.findMany({
      where: { type: { not: "WILAYA" } },
      orderBy: { nom: "asc" },
      include: inclureHierarchie,
    });
  } else if (role === "GAS_PROGRAMME_NATIONAL") {
    // Même périmètre que l'Admin : tous les établissements du réseau.
    // Seuls les produits restent limités à son programme (voir filtreProduit).
    etablissementsCibles = await prisma.etablissement.findMany({
      where: { type: { not: "WILAYA" } },
      orderBy: { nom: "asc" },
      include: inclureHierarchie,
    });
  } else if (role === "GESTIONNAIRE_DRS" || role === "DIRECTEUR_DRS") {
    const moughataasRegion = await prisma.moughataa.findMany({
      where: { drsId: etablissement.drsId },
      select: { id: true },
    });
    const moughataaIds = moughataasRegion.map((m) => m.id);
    etablissementsCibles = await prisma.etablissement.findMany({
      where: {
        OR: [
          { type: "GAS_DRS", drsId: etablissement.drsId },
          { type: "GAS_MOUGHATAA", drsId: etablissement.drsId },
          { type: "FORMATION_SANITAIRE", moughataaId: { in: moughataaIds } },
        ],
      },
      include: inclureHierarchie,
    });
  } else if (role === "GAS_MOUGHATAA" || role === "MEDECIN_CHEF_MOUGHATAA") {
    etablissementsCibles = await prisma.etablissement.findMany({
      where: {
        OR: [
          { id: etablissementId },
          { type: "FORMATION_SANITAIRE", moughataaId: etablissement.moughataaId },
        ],
      },
      include: inclureHierarchie,
    });
  } else if (role === "FORMATION_SANITAIRE" || role === "MEDECIN_CHEF_CENTRE" || role === "RESPONSABLE_FORMATION_SANITAIRE") {
    // Pas de hiérarchie à afficher : juste son propre stock, dans le même
    // format que les autres niveaux pour réutiliser tout le reste de la
    // fonction (tri, lots périmés, nomAffichage, etc.) sans dupliquer de logique.
    etablissementsCibles = await prisma.etablissement.findMany({
      where: { id: etablissementId },
      include: inclureHierarchie,
    });
  } else {
    return res.status(403).json({ erreur: "Cette vue n'est pas disponible pour ton rôle." });
  }

  etablissementsCibles.sort((a, b) => {
    if (a.id === etablissementId) return -1;
    if (b.id === etablissementId) return 1;
    return 0;
  });

  const etablissementIds = etablissementsCibles.map((e) => e.id);

  const filtreProduit =
    role === "GAS_PROGRAMME_NATIONAL" && etablissement.programmeId
      ? { produit: { programmeId: etablissement.programmeId } }
      : {};

  const stocks = await prisma.stock.findMany({
    where: { etablissementId: { in: etablissementIds }, ...filtreProduit },
    include: { produit: true },
  });

  const maintenant = new Date();
  const lotsPerimes = await prisma.lot.findMany({
    where: {
      etablissementId: { in: etablissementIds },
      quantite: { gt: 0 },
      datePeremption: { lt: maintenant },
      ...(filtreProduit.produit ? { produit: filtreProduit.produit } : {}),
    },
    include: { produit: true },
  });

  const lotsDisponibles = await prisma.lot.findMany({
    where: {
      etablissementId: { in: etablissementIds },
      quantite: { gt: 0 },
      ...(filtreProduit.produit ? { produit: filtreProduit.produit } : {}),
    },
    orderBy: { datePeremption: "asc" }, // FEFO
  });
  const prochainLot = prochainLotParCle(lotsDisponibles.filter((l) => l.datePeremption >= maintenant), (l) => `${l.etablissementId}_${l.produitId}`);
  const justifications = await derniereJustificationParCle(etablissementIds);
  // Quantite perimee par couple etablissement_produit (lots perimes encore en stock).
  const perimeParCle = {};
  for (const l of lotsPerimes) {
    const c = l.etablissementId + "_" + l.produitId;
    perimeParCle[c] = (perimeParCle[c] || 0) + l.quantite;
  }

  function nomAffichage(etab) {
    if (etab.type === "GAS_MOUGHATAA" && etab.moughataa?.nom) return `Moughataa ${etab.moughataa.nom}`;
    // Le depot regional garde son propre nom (ex. "Depot regional de l'Assaba").
    return etab.nom;
  }

  function nomRegion(etab) {
    if (etab.type === "GAS_DRS") return etab.drs?.nom || null;
    return etab.moughataa?.drs?.nom || null;
  }
  function nomMoughataaGroupe(etab) {
    if (etab.type === "GAS_MOUGHATAA" || etab.type === "FORMATION_SANITAIRE") return etab.moughataa?.nom || null;
    return null;
  }

  const resultat = etablissementsCibles.map((etab) => ({
    etablissementId: etab.id,
    etablissementNom: nomAffichage(etab),
    type: etab.type,
    regionNom: nomRegion(etab),
    moughataaNom: nomMoughataaGroupe(etab),
    stocks: stocks
      .filter((s) => s.etablissementId === etab.id)
      .map((s) => {
        const cle = `${s.etablissementId}_${s.produitId}`;
        const justif = justificationValidePour(s, justifications[cle]);
        return {
          produitId: s.produitId,
          produit: s.produit.nom,
          quantiteTotale: Math.max(0, s.quantiteTotale - (perimeParCle[cle] || 0)), // stock UTILISABLE (hors lots perimes)
          quantiteGlobale: s.quantiteTotale,
          quantitePerimee: perimeParCle[cle] || 0,
          statut: s.statut,
          seuilMin: s.seuilMin,
          seuilMax: s.seuilMax,
          numeroLot: prochainLot[cle]?.numeroLot || null,
          datePeremption: prochainLot[cle]?.datePeremption || null,
          justificationRequise: STATUTS_JUSTIFICATION_OBLIGATOIRE.includes(s.statut) && !justif,
          derniereJustification: justif
            ? { texte: justif.texte, auteur: justif.utilisateur?.nomComplet || null, date: justif.dateCreation }
            : null,
        };
      }),
    lotsPerimes: lotsPerimes
      .filter((l) => l.etablissementId === etab.id)
      .map((l) => ({
        id: l.id,
        produit: l.produit.nom,
        numeroLot: l.numeroLot,
        datePeremption: l.datePeremption,
        quantite: l.quantite,
      })),
  }));

  return res.json(resultat);
}

// POST /stocks/entree
// Enregistre une réception externe (achat, don) directement dans le stock
// de l'établissement de l'utilisateur connecté — typiquement la CAMEC,
// point d'entrée des produits dans le système. Utilise creerOuIncrementerLot
// pour ne jamais créer de doublon si le numéro de lot existe déjà.
// Body : { produitId, numeroLot, datePeremption, quantite, dateReception?, fournisseur?, prixUnitaire?, note? }
async function entreeStock(req, res) {
  const { role } = req.utilisateur;
  let { etablissementId } = req.utilisateur;
  const { produitId, numeroLot, datePeremption, quantite, dateReception, fournisseur, prixUnitaire, note } = req.body;

  if (role === "ADMIN") {
    const camec = await prisma.etablissement.findFirst({ where: { type: "CAMEC" } });
    if (!camec) {
      return res.status(500).json({ erreur: "Aucun établissement CAMEC trouvé en base." });
    }
    etablissementId = camec.id;
  }
  // Saisie initiale a la CAMEC par le GAS programme national (produits de son
  // programme) et par la GAS Cellule (AUDITEUR rattache a "GAS Cellule", tous produits).
  if (role === "GAS_PROGRAMME_NATIONAL" || role === "AUDITEUR") {
    const moi = await prisma.etablissement.findUnique({ where: { id: req.utilisateur.etablissementId } });
    if (role === "AUDITEUR" && (!moi || moi.nom !== "GAS Cellule")) {
      return res.status(403).json({ erreur: "La saisie initiale est r\u00e9serv\u00e9e \u00e0 la GAS Cellule." });
    }
    const camecSaisie = await prisma.etablissement.findFirst({ where: { type: "CAMEC" } });
    if (!camecSaisie) {
      return res.status(500).json({ erreur: "Aucun \u00e9tablissement CAMEC trouv\u00e9 en base." });
    }
    if (role === "GAS_PROGRAMME_NATIONAL") {
      if (!moi || !moi.programmeId) {
        return res.status(403).json({ erreur: "Votre \u00e9tablissement n'est rattach\u00e9 \u00e0 aucun programme." });
      }
      const produitSaisi = produitId ? await prisma.produit.findUnique({ where: { id: produitId } }) : null;
      if (produitSaisi && produitSaisi.programmeId !== moi.programmeId) {
        return res.status(403).json({ erreur: "Vous ne pouvez saisir que les produits de votre programme." });
      }
    }
    etablissementId = camecSaisie.id;
  }


  const { utilisateurId } = req.utilisateur;

  if (!produitId || !numeroLot || !datePeremption || !quantite) {
    return res.status(400).json({ erreur: "Produit, numéro de lot, date de péremption et quantité sont requis." });
  }
  if (Number(quantite) <= 0) {
    return res.status(400).json({ erreur: "La quantité doit être positive." });
  }

  if (
    prixUnitaire === undefined ||
    prixUnitaire === null ||
    String(prixUnitaire).trim() === "" ||
    !Number.isFinite(Number(prixUnitaire)) ||
    Number(prixUnitaire) < 0
  ) {
    return res.status(400).json({ erreur: "Le prix unitaire est requis (0 si gratuit)." });
  }


  let lot;
  try {
    lot = await creerOuIncrementerLot({
      normaliser: true,
      verifierPeremption: true,
      produitId,
      etablissementId,
      numeroLot,
      datePeremption: new Date(datePeremption),
      quantite: Number(quantite),
      fournisseur: fournisseur || undefined,
      prixUnitaire: prixUnitaire !== undefined && prixUnitaire !== "" ? Number(prixUnitaire) : undefined,
      note: note || undefined,
      dateReception: dateReception ? new Date(dateReception) : undefined,
    });
  } catch (erreur) {
    return res.status(409).json({ erreur: erreur.message });
  }

  const stockExistant = await prisma.stock.findUnique({
    where: { produitId_etablissementId: { produitId, etablissementId } },
  });

  if (stockExistant) {
    await prisma.stock.update({
      where: { produitId_etablissementId: { produitId, etablissementId } },
      data: { quantiteTotale: { increment: Number(quantite) } },
    });
  } else {
    const produit = await prisma.produit.findUnique({ where: { id: produitId } });
    await prisma.stock.create({
      data: {
        produitId,
        etablissementId,
        quantiteTotale: Number(quantite),
        seuilMin: produit?.seuilMinDefaut ?? 0,
        seuilMax: produit?.seuilMaxDefaut ?? 0,
        statut: "RUPTURE",
      },
    });
  }
  const stockMisAJour = await recalculerStatutStock(produitId, etablissementId);

  await prisma.mouvementStock.create({
    data: { lotId: lot.id, type: "ENTREE", quantite: Number(quantite), referenceType: "MANUEL", utilisateurId },
  });

  await rappelerReliquatsCamec(produitId, etablissementId);
  return res.status(201).json({ lot, stock: stockMisAJour });
}

// Rappel : quand du stock d'un produit arrive a la CAMEC, prevenir la CAMEC et
// les etablissements dont une requisition attend un reliquat de ce produit.
// N'interrompt jamais l'entree de stock en cas d'erreur.
async function rappelerReliquatsCamec(produitId, etablissementId) {
  try {
    const etab = await prisma.etablissement.findUnique({ where: { id: etablissementId } });
    if (!etab || etab.type !== "CAMEC") return;
    const produit = await prisma.produit.findUnique({ where: { id: produitId } });
    const stock = await prisma.stock.findUnique({
      where: { produitId_etablissementId: { produitId, etablissementId } },
    });
    const disponible = stock ? stock.quantiteTotale : 0;
    if (disponible <= 0) return;
    const enAttente = await prisma.requisition.findMany({
      where: {
        niveauActuelId: etablissementId,
        statut: "VALIDEE",
        lignes: { some: { produitId, quantiteValidee: { gt: 0 }, quantiteManquante: { gt: 0 } } },
      },
      include: { lignes: { where: { produitId } } },
    });
    const nom = produit ? produit.nom : "ce produit";
    for (const r of enAttente) {
      const manque = r.lignes.reduce((acc, l) => acc + (l.quantiteValidee || 0), 0);
      const cibles = [
        {
          id: etablissementId,
          message: `Du stock de "${nom}" est maintenant disponible \u00e0 la CAMEC (${disponible}). La r\u00e9quisition N\u00b0${r.numero} attend un reliquat de ${manque} : relancez l'envoi.`,
        },
        {
          id: r.etablissementDemandeurId,
          message: `Du stock de "${nom}" est maintenant disponible \u00e0 la CAMEC. Votre r\u00e9quisition N\u00b0${r.numero} attend un reliquat de ${manque} ; l'envoi peut \u00eatre relanc\u00e9.`,
        },
      ];
      for (const c of cibles) {
        const dejaLa = await prisma.notification.findFirst({
          where: { etablissementId: c.id, type: "RELANCE", requisitionId: r.id, produitId, lue: false },
        });
        if (dejaLa) continue;
        await prisma.notification.create({
          data: {
            etablissementId: c.id,
            etablissementAuteurId: etablissementId,
            type: "RELANCE",
            message: c.message,
            requisitionId: r.id,
            produitId,
          },
        });
      }
    }
  } catch (e) {
    console.error("Rappel de reliquat impossible :", e.message);
  }
}

// POST /stocks/dispensation
// Body : { produitId, quantite, typeBeneficiaire, beneficiaire }
// typeBeneficiaire : PATIENT | LABORATOIRE | MATERNITE | SERVICE
// beneficiaire : obligatoire (nom, téléphone ou code du bénéficiaire)
async function enregistrerDispensation(req, res) {
  const { etablissementId, utilisateurId, role } = req.utilisateur;
  if (role !== "FORMATION_SANITAIRE") {
    return res.status(403).json({ erreur: "Seule une formation sanitaire peut enregistrer une dispensation." });
  }

  const { produitId, quantite, typeBeneficiaire, beneficiaire } = req.body;
  if (!produitId || !quantite || Number(quantite) <= 0) {
    return res.status(400).json({ erreur: "Produit et quantité valide requis." });
  }

  const typesValides = ["PATIENT", "LABORATOIRE", "MATERNITE", "SERVICE"];
  if (!typeBeneficiaire || !typesValides.includes(typeBeneficiaire)) {
    return res.status(400).json({ erreur: "Type de bénéficiaire requis et invalide." });
  }
  if (typeBeneficiaire !== "PATIENT" && !String(beneficiaire || "").trim()) {
    return res.status(400).json({ erreur: "Le nom, t\u00e9l\u00e9phone ou code du b\u00e9n\u00e9ficiaire est requis." });
  }
  // Code guichet : obligatoire pour VIH/hepatites/TB, facultatif sinon.
  const { resoudreBeneficiaire } = require("../utils/codeGuichet");
  const resolutionGuichet = await resoudreBeneficiaire(
    prisma,
    [produitId].filter(Boolean),
    typeBeneficiaire,
    beneficiaire
  );
  if (resolutionGuichet.erreur) {
    return res.status(400).json({ erreur: resolutionGuichet.erreur });
  }
  const beneficiaireFinal = resolutionGuichet.beneficiaire;

  const { lotsChoisis, quantiteNonCouverte } = await selectionnerLotFEFO(produitId, etablissementId, Number(quantite));
  if (quantiteNonCouverte > 0) {
    return res.status(400).json({ erreur: `Stock insuffisant : ${quantiteNonCouverte} unité(s) manquante(s).` });
  }

  // Prix fige de la dispensation : cout des lots preleves + marge selon le niveau de la formation sanitaire.
  const etabDispensation = await prisma.etablissement.findUnique({
    where: { id: etablissementId },
    select: { niveau: true },
  });
  const clesMarge = [];
  if (etabDispensation && etabDispensation.niveau) clesMarge.push("marge_" + etabDispensation.niveau);
  clesMarge.push("marge_pourcent");
  const paramsMarge = await prisma.parametreSysteme.findMany({ where: { cle: { in: clesMarge } } });
  const valeurMarge = (cle) => {
    const p = paramsMarge.find((x) => x.cle === cle);
    if (!p || String(p.valeur).trim() === "") return null;
    const n = Number(p.valeur);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  let margeValeur = null;
  for (const cle of clesMarge) {
    const v = valeurMarge(cle);
    if (v !== null) {
      margeValeur = v;
      break;
    }
  }
  if (margeValeur === null) margeValeur = 0;
  const lotsPrix = await prisma.lot.findMany({
    where: { id: { in: lotsChoisis.map((l) => l.lotId) } },
    select: { id: true, prixUnitaire: true },
  });
  const prixParLot = new Map(lotsPrix.map((l) => [l.id, l.prixUnitaire]));
  let coutTotal = 0;
  let prixInconnu = false;
  for (const lc of lotsChoisis) {
    const p = prixParLot.get(lc.lotId);
    if (p === null || p === undefined) prixInconnu = true;
    else coutTotal += lc.quantite * Number(p);
  }
  const montantFige = prixInconnu ? null : Math.round(coutTotal * (1 + margeValeur / 100) * 100) / 100;
  const prixUnitaireFige =
    montantFige === null ? null : Math.round((montantFige / Number(quantite)) * 100) / 100;

  const dispensation = await prisma.dispensation.create({
    data: {
      montantTotal: montantFige,
      prixUnitaire: prixUnitaireFige,
      margePourcent: montantFige === null ? null : margeValeur,
      etablissementId,
      produitId,
      quantite: Number(quantite),
      typeBeneficiaire,
      beneficiaire: beneficiaireFinal,
      utilisateurId,
    },
  });

  for (const lotChoisi of lotsChoisis) {
    await prisma.lot.update({ where: { id: lotChoisi.lotId }, data: { quantite: { decrement: lotChoisi.quantite } } });
    await prisma.mouvementStock.create({
      data: {
        lotId: lotChoisi.lotId,
        type: "SORTIE",
        quantite: lotChoisi.quantite,
        referenceType: "DISPENSATION",
        referenceId: dispensation.id,
        utilisateurId,
      },
    });
  }

  await prisma.stock.update({
    where: { produitId_etablissementId: { produitId, etablissementId } },
    data: { quantiteTotale: { decrement: Number(quantite) } },
  });
  await recalculerStatutStock(produitId, etablissementId);

  return res.status(201).json({ message: "Dispensation enregistrée.", dispensation: { ...dispensation, prixUnitaireMoyen: dispensation.prixUnitaire } });
}

// GET /stocks/dispensation/rapport?dateDebut=YYYY-MM-DD&dateFin=YYYY-MM-DD
// Rapport complet des dispensations de la formation sanitaire connectée,
// sur une période ajustable dynamiquement (les deux dates sont optionnelles ;
// sans elles, tout l'historique est renvoyé). Chaque formation sanitaire ne
// voit que ses propres dispensations — c'est la contrepartie "lecture" de la
// traçabilité obligatoire mise en place à l'enregistrement.
//
// Le nom de l'établissement est renvoyé avec le rapport pour que le document
// exporté (PDF, image, impression) indique toujours de quelle formation
// sanitaire il provient — sans ça, un rapport imprimé ne se distingue pas
// d'un autre.
async function rapportDispensations(req, res) {
  const { etablissementId, role } = req.utilisateur;
  const ROLES_PERMIS = ["FORMATION_SANITAIRE", "MEDECIN_CHEF_MOUGHATAA", "DIRECTEUR_DRS", "GAS_PROGRAMME_NATIONAL", "ADMIN"];
  if (!ROLES_PERMIS.includes(role)) {
    return res.status(403).json({ erreur: "Le rapport de dispensation n'est pas disponible pour votre r\u00f4le." });
  }

  const etablissement = etablissementId
    ? await prisma.etablissement.findUnique({ where: { id: etablissementId } })
    : null;
  if (role !== "ADMIN" && !etablissement) {
    return res.status(403).json({ erreur: "Aucun \u00e9tablissement rattach\u00e9 \u00e0 votre compte." });
  }

  // Perimetre de visibilite selon le role.
  let filtreFs = null;
  let filtreProgrammeId = null;
  const superviseur = role !== "FORMATION_SANITAIRE";

  if (role === "FORMATION_SANITAIRE") {
    filtreFs = { id: etablissementId };
  } else if (role === "MEDECIN_CHEF_MOUGHATAA") {
    if (!etablissement.moughataaId) return res.status(403).json({ erreur: "Aucune moughataa rattach\u00e9e \u00e0 votre compte." });
    filtreFs = { type: "FORMATION_SANITAIRE", moughataaId: etablissement.moughataaId };
  } else if (role === "DIRECTEUR_DRS") {
    if (!etablissement.drsId) return res.status(403).json({ erreur: "Aucune DRS rattach\u00e9e \u00e0 votre compte." });
    filtreFs = { type: "FORMATION_SANITAIRE", drsId: etablissement.drsId };
  } else if (role === "GAS_PROGRAMME_NATIONAL") {
    filtreFs = { type: "FORMATION_SANITAIRE" };
    filtreProgrammeId = etablissement.programmeId || null;
  } else {
    filtreFs = { type: "FORMATION_SANITAIRE" };
  }

  const fosaPerimetre = await prisma.etablissement.findMany({
    where: filtreFs,
    select: { id: true, nom: true, drsId: true, moughataaId: true },
    orderBy: { nom: "asc" },
  });

  // Regions et moughataas du perimetre (pour les filtres de l'ecran).
  const idsDrs = Array.from(new Set(fosaPerimetre.map((f) => f.drsId).filter(Boolean)));
  const idsMoughataas = Array.from(new Set(fosaPerimetre.map((f) => f.moughataaId).filter(Boolean)));
  const regions = idsDrs.length
    ? await prisma.drs.findMany({ where: { id: { in: idsDrs } }, select: { id: true, nom: true }, orderBy: { nom: "asc" } })
    : [];
  const moughataas = idsMoughataas.length
    ? await prisma.moughataa.findMany({ where: { id: { in: idsMoughataas } }, select: { id: true, nom: true, drsId: true }, orderBy: { nom: "asc" } })
    : [];

  let idsVisibles = fosaPerimetre.map((f) => f.id);

  // Un superviseur peut restreindre a une region, une moughataa ou une seule
  // formation sanitaire de son perimetre (tout choix hors perimetre est refuse).
  let fosaChoisie = null;
  let regionChoisie = null;
  let moughataaChoisie = null;
  if (superviseur) {
    const demande = req.query.etablissementId ? String(req.query.etablissementId) : "";
    const demandeDrs = req.query.drsId ? String(req.query.drsId) : "";
    const demandeMoughataa = req.query.moughataaId ? String(req.query.moughataaId) : "";
    if (demande) {
      fosaChoisie = fosaPerimetre.find((f) => f.id === demande) || null;
      if (!fosaChoisie) return res.status(403).json({ erreur: "Cet \u00e9tablissement n'est pas dans votre p\u00e9rim\u00e8tre." });
      idsVisibles = [fosaChoisie.id];
    } else if (demandeDrs || demandeMoughataa) {
      regionChoisie = demandeDrs ? regions.find((r) => r.id === demandeDrs) || null : null;
      moughataaChoisie = demandeMoughataa ? moughataas.find((m) => m.id === demandeMoughataa) || null : null;
      if ((demandeDrs && !regionChoisie) || (demandeMoughataa && !moughataaChoisie)) {
        return res.status(403).json({ erreur: "Cette zone n'est pas dans votre p\u00e9rim\u00e8tre." });
      }
      idsVisibles = fosaPerimetre
        .filter((f) => (!demandeDrs || f.drsId === demandeDrs) && (!demandeMoughataa || f.moughataaId === demandeMoughataa))
        .map((f) => f.id);
    }
  }

  const { dateDebut, dateFin } = req.query;
  const filtreDate = {};
  if (dateDebut) filtreDate.gte = new Date(dateDebut);
  if (dateFin) {
    const fin = new Date(dateFin);
    fin.setHours(23, 59, 59, 999);
    filtreDate.lte = fin;
  }

  // Base : perimetre + dates + programme du coordinateur.
  const whereBase = {
    etablissementId: { in: idsVisibles },
    statut: "ACTIVE",
    ...(Object.keys(filtreDate).length ? { dateDispensation: filtreDate } : {}),
    ...(filtreProgrammeId ? { produit: { programmeId: filtreProgrammeId } } : {}),
  };

  // Filtres optionnels, appliques dans la base de donnees.
  const programmeDe = (categorie) => {
    const c = String(categorie || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (c.startsWith("arv") || c.startsWith("tests rapides")) return "VIH";
    if (c.startsWith("hepatites")) return "HEP";
    if (c.startsWith("tb") || c.startsWith("cartouches")) return "TB";
    if (c.startsWith("paludisme")) return "PALU";
    if (c.startsWith("io -") || c.startsWith("io ")) return "IO";
    return "AUTRES";
  };
  const TYPES_VALIDES = ["PATIENT", "LABORATOIRE", "MATERNITE", "SERVICE", "AUTRE"];
  const CLES_PROGRAMMES = ["VIH", "HEP", "TB", "PALU", "IO", "AUTRES"];
  const SANS_CODE = "Sans code";

  const where = { ...whereBase };
  const produitWhere = {};
  if (filtreProgrammeId) produitWhere.programmeId = filtreProgrammeId;

  const typeDemande = TYPES_VALIDES.includes(String(req.query.type || "")) ? String(req.query.type) : "";
  const codeDemande = ["avec", "sans"].includes(String(req.query.code || "")) ? String(req.query.code) : "";
  if (typeDemande) where.typeBeneficiaire = typeDemande;
  if (codeDemande) {
    if (typeDemande && typeDemande !== "PATIENT") {
      where.id = "aucun";
    } else {
      where.typeBeneficiaire = "PATIENT";
      where.beneficiaire = codeDemande === "sans" ? SANS_CODE : { not: SANS_CODE };
    }
  }

  const programmeDemande = CLES_PROGRAMMES.includes(String(req.query.programme || "")) ? String(req.query.programme) : "";
  if (programmeDemande) {
    const cats = await prisma.produit.findMany({ distinct: ["categorie"], select: { categorie: true } });
    const liste = cats.map((c) => c.categorie).filter((c) => c && programmeDe(c) === programmeDemande);
    if (programmeDemande === "AUTRES") produitWhere.OR = [{ categorie: null }, { categorie: { in: liste } }];
    else produitWhere.categorie = { in: liste };
  }

  const produitTexte = String(req.query.produit || "").trim();
  if (produitTexte) produitWhere.nom = { contains: produitTexte, mode: "insensitive" };
  if (Object.keys(produitWhere).length) where.produit = produitWhere;

  const rechercheTexte = String(req.query.recherche || "").trim();
  if (rechercheTexte) {
    where.OR = [
      { beneficiaire: { contains: rechercheTexte, mode: "insensitive" } },
      { produit: { nom: { contains: rechercheTexte, mode: "insensitive" } } },
      { utilisateur: { nomComplet: { contains: rechercheTexte, mode: "insensitive" } } },
      { etablissement: { nom: { contains: rechercheTexte, mode: "insensitive" } } },
    ];
  }

  let libelle;
  if (!superviseur) libelle = etablissement ? etablissement.nom : null;
  else if (fosaChoisie) libelle = fosaChoisie.nom;
  else if (moughataaChoisie) libelle = "Moughataa : " + moughataaChoisie.nom;
  else if (regionChoisie) libelle = "R\u00e9gion : " + regionChoisie.nom;
  else libelle = "Toutes les formations sanitaires de votre p\u00e9rim\u00e8tre";

  const inclusion = {
    produit: true,
    etablissement: { select: { nom: true } },
    utilisateur: { select: { nomComplet: true } },
  };
  const versLigne = (d) => ({
    id: d.id,
    date: d.dateDispensation,
    etablissementId: d.etablissementId,
    etablissement: d.etablissement ? d.etablissement.nom : null,
    produit: d.produit.nom,
    categorie: d.produit.categorie,
    quantite: d.quantite,
    typeBeneficiaire: d.typeBeneficiaire,
    beneficiaire: d.beneficiaire,
    enregistrePar: d.utilisateur ? d.utilisateur.nomComplet : null,
    montantTotal: d.montantTotal,
  });

  const pagine = req.query.page !== undefined && String(req.query.page) !== "";

  // ---- Mode pagine : le serveur renvoie une page a la fois ----
  if (pagine) {
    const taille = Math.min(Math.max(parseInt(req.query.taille, 10) || 25, 1), 20000);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const [total, agregat, lignesDb, groupes] = await Promise.all([
      prisma.dispensation.count({ where }),
      prisma.dispensation.aggregate({ where, _sum: { quantite: true } }),
      prisma.dispensation.findMany({
        where,
        include: inclusion,
        orderBy: { dateDispensation: "desc" },
        skip: (page - 1) * taille,
        take: taille,
      }),
      prisma.dispensation.groupBy({ by: ["produitId"], where: whereBase }),
    ]);
    const idsProduits = groupes.map((g) => g.produitId);
    const produitsPerimetre = idsProduits.length
      ? await prisma.produit.findMany({ where: { id: { in: idsProduits } }, select: { nom: true }, orderBy: { nom: "asc" } })
      : [];

    return res.json({
      etablissement: libelle,
      superviseur,
      regions: superviseur ? regions : [],
      moughataas: superviseur ? moughataas : [],
      etablissements: superviseur ? fosaPerimetre : [],
      produits: Array.from(new Set(produitsPerimetre.map((p) => p.nom))),
      pagination: { page, taille, total, pages: Math.max(1, Math.ceil(total / taille)) },
      tronque: false,
      periode: { dateDebut: dateDebut || null, dateFin: dateFin || null },
      totalDispensations: total,
      totalQuantite: (agregat._sum && agregat._sum.quantite) || 0,
      lignes: lignesDb.map(versLigne),
    });
  }

  // ---- Mode complet (rapport des formations sanitaires) : comportement d'origine ----
  const LIMITE = 20000;
  const dispensations = await prisma.dispensation.findMany({
    where,
    include: inclusion,
    orderBy: { dateDispensation: "desc" },
    take: LIMITE,
  });

  let montantTotalGeneral = 0;
  let nbSansPrix = 0;
  let totalQuantite = 0;
  const parType = {};
  const parProduit = {};
  for (const d of dispensations) {
    const montant = d.montantTotal === null || d.montantTotal === undefined ? null : Number(d.montantTotal);
    if (montant === null) nbSansPrix += 1; else montantTotalGeneral += montant;
    totalQuantite += d.quantite;
    const t = (parType[d.typeBeneficiaire] = parType[d.typeBeneficiaire] || { typeBeneficiaire: d.typeBeneficiaire, nombre: 0, quantite: 0, montantTotal: 0 });
    t.nombre += 1; t.quantite += d.quantite; t.montantTotal += montant || 0;
    const p = (parProduit[d.produitId] = parProduit[d.produitId] || { produitId: d.produitId, produit: d.produit.nom, categorie: d.produit.categorie, nombre: 0, quantite: 0, montantTotal: 0 });
    p.nombre += 1; p.quantite += d.quantite; p.montantTotal += montant || 0;
  }

  return res.json({
    etablissement: libelle,
    superviseur,
    regions: superviseur ? regions : [],
    moughataas: superviseur ? moughataas : [],
    etablissements: superviseur ? fosaPerimetre : [],
    tronque: dispensations.length >= LIMITE,
    periode: { dateDebut: dateDebut || null, dateFin: dateFin || null },
    totalDispensations: dispensations.length,
    totalQuantite,
    montantTotalGeneral,
    nbSansPrix,
    parType: Object.values(parType),
    parProduit: Object.values(parProduit),
    lignes: dispensations.map(versLigne),
  });
}

// GET /stocks/cmm
async function calculerCmm(req, res) {
  const { etablissementId, role } = req.utilisateur;
  const etablissement = await prisma.etablissement.findUnique({ where: { id: etablissementId } });

  let filtreFs = null;
  let filtreProgrammeId = null;

  if (role === "FORMATION_SANITAIRE" || role === "MEDECIN_CHEF_CENTRE" || role === "RESPONSABLE_FORMATION_SANITAIRE") {
    filtreFs = { id: etablissementId };
  } else if (role === "GAS_MOUGHATAA" || role === "MEDECIN_CHEF_MOUGHATAA") {
    filtreFs = { type: "FORMATION_SANITAIRE", moughataaId: etablissement.moughataaId };
  } else if (role === "GESTIONNAIRE_DRS") {
    filtreFs = { type: "FORMATION_SANITAIRE", drsId: etablissement.drsId };
  } else if (role === "GAS_PROGRAMME_NATIONAL") {
    filtreFs = { type: "FORMATION_SANITAIRE" };
    filtreProgrammeId = etablissement.programmeId;
  } else if (role === "GESTIONNAIRE_CAMEC" || role === "ADMIN") {
    filtreFs = { type: "FORMATION_SANITAIRE" };
  } else {
    return res.status(403).json({ erreur: "Le CMM n'est pas disponible pour ton rôle." });
  }

  const formationsSanitaires = await prisma.etablissement.findMany({ where: filtreFs });
  const fsIds = formationsSanitaires.map((f) => f.id);
  if (fsIds.length === 0) return res.json([]);

  const ilYA6Mois = new Date();
  ilYA6Mois.setMonth(ilYA6Mois.getMonth() - 6);

  const annuleesIds = await idsDispensationsAnnulees();
  const mouvements = await prisma.mouvementStock.findMany({
    where: {
      type: "SORTIE",
      referenceType: "DISPENSATION",
      ...(annuleesIds.length > 0 ? { OR: [{ referenceId: null }, { referenceId: { notIn: annuleesIds } }] } : {}),
      dateMouvement: { gte: ilYA6Mois },
      lot: {
        etablissementId: { in: fsIds },
        ...(filtreProgrammeId ? { produit: { programmeId: filtreProgrammeId } } : {}),
      },
    },
    include: { lot: { include: { produit: true } } },
  });

  // Regroupement par produitId (pas par nom) — deux produits différents du
  // catalogue peuvent porter exactement le même nom ; les regrouper par nom
  // ferait fuiter le CMM de l'un vers l'autre. L'ID est la seule clé fiable,
  // le nom n'étant récupéré qu'à l'affichage.
  const totalParProduitId = {};
  const nomParProduitId = {};
  for (const m of mouvements) {
    const id = m.lot.produitId;
    totalParProduitId[id] = (totalParProduitId[id] || 0) + m.quantite;
    nomParProduitId[id] = m.lot.produit.nom;
  }

  const resultat = Object.entries(totalParProduitId).map(([produitId, total]) => ({
    produitId,
    produit: nomParProduitId[produitId],
    cmm: Math.round((total / 6) * 100) / 100,
  }));

  return res.json(resultat);
}

// GET /stocks/dmm-propre
async function dmmPropre(req, res) {
  const { etablissementId, role } = req.utilisateur;

  if (!["GAS_MOUGHATAA", "MEDECIN_CHEF_MOUGHATAA", "GESTIONNAIRE_DRS", "DIRECTEUR_DRS", "GESTIONNAIRE_CAMEC", "ADMIN"].includes(role)) {
    return res.status(403).json({ erreur: "Le DMM propre n'est pas disponible pour ton rôle." });
  }

  const dmmMap = await cmmParProduit(etablissementId, "BL");
  const produits = await prisma.produit.findMany();

  // produitId inclus explicitement : deux produits homonymes du catalogue ne
  // doivent jamais être confondus une fois reconvertis en nom pour l'affichage.
  const resultat = produits
    .filter((p) => dmmMap[p.id])
    .map((p) => ({ produitId: p.id, produit: p.nom, dmm: dmmMap[p.id] }));

  return res.json(resultat);
}

const N_MOIS_CIBLE = {
  FORMATION_SANITAIRE: 1,
  GAS_MOUGHATAA: 3,
  GAS_DRS: 6,
};

async function stockPhysiqueParProduit(etablissementId) {
  const stocks = await prisma.stock.findMany({ where: { etablissementId } });
  const map = {};
  for (const s of stocks) map[s.produitId] = s.quantiteTotale;
  return map;
}

function fusionner(cible, source) {
  for (const [produitId, quantite] of Object.entries(source)) {
    cible[produitId] = (cible[produitId] || 0) + quantite;
  }
  return cible;
}

// Stock disponible cumule d'un etablissement (lui-meme + niveaux en dessous).
// Version rapide : quelques requetes groupees au lieu d'une requete par
// etablissement (la base est distante, chaque aller-retour coute cher).
async function stockDisponibleCumule(etablissement) {
  const ids = new Set([etablissement.id]);

  async function idsFormations(moughataaIds) {
    const liste = moughataaIds.filter((m) => m !== null && m !== undefined);
    if (liste.length === 0) return [];
    const fos = await prisma.etablissement.findMany({
      where: { type: "FORMATION_SANITAIRE", moughataaId: { in: liste } },
      select: { id: true },
    });
    return fos.map((f) => f.id);
  }

  if (etablissement.type === "GAS_MOUGHATAA") {
    for (const id of await idsFormations([etablissement.moughataaId])) ids.add(id);
  }

  if (etablissement.type === "GAS_DRS" || etablissement.type === "CAMEC") {
    let drsIds = [];
    if (etablissement.type === "GAS_DRS") {
      drsIds = [etablissement.drsId].filter((d) => d !== null && d !== undefined);
    } else {
      const etabsDrs = await prisma.etablissement.findMany({
        where: { type: "GAS_DRS" },
        select: { id: true, drsId: true },
      });
      const vus = new Set();
      for (const e of etabsDrs) {
        if (e.drsId && !vus.has(e.drsId)) {
          vus.add(e.drsId);
          ids.add(e.id);
        }
      }
      drsIds = Array.from(vus);
    }

    const moughataas =
      drsIds.length > 0
        ? await prisma.etablissement.findMany({
            where: { type: "GAS_MOUGHATAA", drsId: { in: drsIds } },
            select: { id: true, moughataaId: true },
          })
        : [];
    for (const m of moughataas) ids.add(m.id);
    for (const id of await idsFormations(moughataas.map((m) => m.moughataaId))) ids.add(id);
  }

  const sommes = await prisma.stock.groupBy({
    by: ["produitId"],
    where: { etablissementId: { in: Array.from(ids) } },
    _sum: { quantiteTotale: true },
  });
  const total = {};
  for (const s of sommes) total[s.produitId] = s._sum.quantiteTotale || 0;
  return total;
}

async function cmmParProduit(etablissementId, referenceType) {
  const annuleesIds = referenceType === "DISPENSATION" ? await idsDispensationsAnnulees() : [];
  const ilYA6Mois = new Date();
  ilYA6Mois.setMonth(ilYA6Mois.getMonth() - 6);

  const mouvements = await prisma.mouvementStock.findMany({
    where: {
      type: "SORTIE",
      referenceType,
      dateMouvement: { gte: ilYA6Mois },
      lot: { etablissementId },
      ...(annuleesIds.length > 0 ? { OR: [{ referenceId: null }, { referenceId: { notIn: annuleesIds } }] } : {}),
    },
    include: { lot: true },
  });

  const totalParProduit = {};
  for (const m of mouvements) {
    totalParProduit[m.lot.produitId] = (totalParProduit[m.lot.produitId] || 0) + m.quantite;
  }

  // Diviseur dynamique : nombre de mois reellement ecoules depuis la premiere
  // entree du produit dans l'etablissement (entre 1 et 6), pour ne pas
  // sous-estimer la CMM d'une unite qui demarre.
  const premieres = await prisma.lot.groupBy({
    by: ["produitId"],
    where: { etablissementId },
    _min: { dateReception: true },
  });
  const maintenant = Date.now();
  const diviseurs = {};
  for (const p of premieres) {
    const debut = p._min.dateReception;
    if (!debut) continue;
    const mois = (maintenant - new Date(debut).getTime()) / (30 * 24 * 3600 * 1000);
    diviseurs[p.produitId] = Math.min(6, Math.max(1, Math.ceil(mois)));
  }

  const cmm = {};
  for (const [produitId, total] of Object.entries(totalParProduit)) {
    cmm[produitId] = Math.round((total / (diviseurs[produitId] || 6)) * 100) / 100;
  }
  return cmm;
}

async function calculerCommandeSuggereePourEtablissement(etablissementId) {
  const etablissement = await prisma.etablissement.findUnique({ where: { id: etablissementId } });
  if (!etablissement) throw new Error("Établissement introuvable.");

  const referenceType = etablissement.type === "FORMATION_SANITAIRE" ? "DISPENSATION" : "BL";
  const [cmm, disponible] = await Promise.all([
    cmmParProduit(etablissementId, referenceType),
    stockDisponibleCumule(etablissement),
  ]);

  const n = N_MOIS_CIBLE[etablissement.type] || 0;
  const produits = await prisma.produit.findMany();

  return produits.map((p) => {
    const cmmProduit = cmm[p.id] || 0;
    const stockDisponible = disponible[p.id] || 0;
    // Cible = 2N x CMM : on vise une couverture de 2 fois le nombre de mois
    // cible du niveau, pour amortir les variations de consommation entre
    // deux commandes successives.
    const cible = 2 * n * cmmProduit;
    const quantiteSuggeree = Math.max(0, Math.round(cible - stockDisponible));
    return {
      produitId: p.id,
      produit: p.nom,
      cmm: cmmProduit,
      stockDisponible,
      quantiteSuggeree,
    };
  });
}

// GET /stocks/commande-suggeree
async function commandeSuggeree(req, res) {
  const { etablissementId, role } = req.utilisateur;

  if (!["FORMATION_SANITAIRE", "GAS_MOUGHATAA", "GESTIONNAIRE_DRS", "GESTIONNAIRE_CAMEC", "ADMIN"].includes(role)) {
    return res.status(403).json({ erreur: "La commande suggérée n'est pas disponible pour ton rôle." });
  }

  try {
    const resultat = await calculerCommandeSuggereePourEtablissement(etablissementId);
    return res.json(resultat);
  } catch (erreur) {
    console.error("Erreur lors du calcul de la commande suggérée :", erreur);
    return res.status(500).json({ erreur: "Erreur serveur lors du calcul de la commande suggérée." });
  }
}

// GET /stocks/croisement?produitId=xxx&regroupement=moughataa|formationsanitaire
async function croisementStock(req, res) {
  const { etablissementId, role } = req.utilisateur;
  const { produitId, produitIds, regroupement } = req.query;

  const listeProduits = produitIds
    ? produitIds.split(",").map((p) => p.trim()).filter(Boolean)
    : produitId
    ? [produitId]
    : [];

  if (listeProduits.length === 0) {
    return res.status(400).json({ erreur: "Au moins un produit est requis." });
  }

  const etablissement = await prisma.etablissement.findUnique({ where: { id: etablissementId } });

  let etablissementsCibles = [];
  let regroupementsAutorises = [];

  if (role === "ADMIN") {
    etablissementsCibles = await prisma.etablissement.findMany({
      where: { type: { not: "WILAYA" } },
      include: { drs: true, moughataa: { include: { drs: true } } },
    });
    regroupementsAutorises = ["drs", "moughataa", "formationsanitaire"];
  } else if (role === "GAS_PROGRAMME_NATIONAL") {
    const produitsChoisis = await prisma.produit.findMany({ where: { id: { in: listeProduits } } });
    const horsProgramme = produitsChoisis.find((p) => p.programmeId !== etablissement.programmeId);
    if (produitsChoisis.length !== listeProduits.length || horsProgramme) {
      return res.status(403).json({ erreur: "Un ou plusieurs produits sélectionnés n'appartiennent pas à ton programme." });
    }
    etablissementsCibles = await prisma.etablissement.findMany({
      where: { type: { in: ["GAS_DRS", "GAS_MOUGHATAA", "FORMATION_SANITAIRE"] } },
      include: { drs: true, moughataa: { include: { drs: true } } },
    });
    regroupementsAutorises = ["drs", "moughataa"];
  } else if (role === "GESTIONNAIRE_DRS" || role === "DIRECTEUR_DRS") {
    const moughataasRegion = await prisma.moughataa.findMany({
      where: { drsId: etablissement.drsId },
      select: { id: true },
    });
    const moughataaIds = moughataasRegion.map((m) => m.id);

    etablissementsCibles = await prisma.etablissement.findMany({
      where: {
        OR: [
          { type: "GAS_DRS", drsId: etablissement.drsId },
          { type: "GAS_MOUGHATAA", drsId: etablissement.drsId },
          { type: "FORMATION_SANITAIRE", moughataaId: { in: moughataaIds } },
        ],
      },
      include: { moughataa: true },
    });
    regroupementsAutorises = ["moughataa", "formationsanitaire"];
  } else if (role === "GAS_MOUGHATAA" || role === "MEDECIN_CHEF_MOUGHATAA") {
    etablissementsCibles = await prisma.etablissement.findMany({
      where: {
        OR: [
          { id: etablissementId },
          { type: "FORMATION_SANITAIRE", moughataaId: etablissement.moughataaId },
        ],
      },
    });
    regroupementsAutorises = ["formationsanitaire"];
  } else {
    return res.status(403).json({ erreur: "Cette vue n'est pas disponible pour ton rôle." });
  }

  const regroupementFinal = regroupementsAutorises.includes(regroupement)
    ? regroupement
    : regroupementsAutorises[0];

  const etablissementIds = etablissementsCibles.map((e) => e.id);
  const stocks = await prisma.stock.findMany({
    where: { etablissementId: { in: etablissementIds }, produitId: { in: listeProduits } },
  });

  function quantiteEtab(etabId) {
    return stocks.filter((s) => s.etablissementId === etabId).reduce((acc, s) => acc + s.quantiteTotale, 0);
  }

  let lignes;
  if (regroupementFinal === "drs") {
    const totaux = {};
    for (const etab of etablissementsCibles) {
      const quantite = quantiteEtab(etab.id);
      if (quantite === 0 && !stocks.some((s) => s.etablissementId === etab.id)) continue;
      const cle = etab.type === "GAS_DRS" ? etab.nom : etab.moughataa?.drs?.nom;
      if (!cle) continue;
      totaux[cle] = (totaux[cle] || 0) + quantite;
    }
    lignes = Object.entries(totaux).map(([nom, quantite]) => ({ nom, quantite }));
  } else if (regroupementFinal === "moughataa") {
    const totaux = {};
    for (const etab of etablissementsCibles) {
      const quantite = quantiteEtab(etab.id);
      if (quantite === 0 && !stocks.some((s) => s.etablissementId === etab.id)) continue;
      const cle = etab.moughataa?.nom;
      if (!cle) continue;
      totaux[cle] = (totaux[cle] || 0) + quantite;
    }
    lignes = Object.entries(totaux).map(([nom, quantite]) => ({ nom, quantite }));
  } else {
    lignes = etablissementsCibles.map((etab) => ({
      nom: etab.type === "GAS_MOUGHATAA" ? `Dépôt ${etab.nom}` : etab.nom,
      quantite: quantiteEtab(etab.id),
    }));
  }

  lignes.sort((a, b) => b.quantite - a.quantite);
  const total = lignes.reduce((acc, l) => acc + l.quantite, 0);

  return res.json({ regroupement: regroupementFinal, regroupementsDisponibles: regroupementsAutorises, lignes, total });
}

async function perimetreEtablissementIds(etablissementId, role) {
  if (role === "ADMIN" || role === "AUDITEUR") return null;

  const etablissement = await prisma.etablissement.findUnique({ where: { id: etablissementId } });

  if (role === "GESTIONNAIRE_CAMEC") {
    const etabs = await prisma.etablissement.findMany({
      where: { OR: [{ id: etablissementId }, { type: "GAS_DRS" }] },
      select: { id: true },
    });
    return etabs.map((e) => e.id);
  }

  if (role === "GAS_PROGRAMME_NATIONAL") {
    const etabs = await prisma.etablissement.findMany({ where: { type: "GAS_DRS" }, select: { id: true } });
    return etabs.map((e) => e.id);
  }

  if (role === "GESTIONNAIRE_DRS" || role === "DIRECTEUR_DRS") {
    const moughataasRegion = await prisma.moughataa.findMany({
      where: { drsId: etablissement.drsId },
      select: { id: true },
    });
    const moughataaIds = moughataasRegion.map((m) => m.id);
    const etabs = await prisma.etablissement.findMany({
      where: {
        OR: [
          { type: "GAS_DRS", drsId: etablissement.drsId },
          { type: "GAS_MOUGHATAA", drsId: etablissement.drsId },
          { type: "FORMATION_SANITAIRE", moughataaId: { in: moughataaIds } },
        ],
      },
      select: { id: true },
    });
    return etabs.map((e) => e.id);
  }

  if (role === "GAS_MOUGHATAA" || role === "MEDECIN_CHEF_MOUGHATAA") {
    const etabs = await prisma.etablissement.findMany({
      where: {
        OR: [{ id: etablissementId }, { type: "FORMATION_SANITAIRE", moughataaId: etablissement.moughataaId }],
      },
      select: { id: true },
    });
    return etabs.map((e) => e.id);
  }

  return [etablissementId];
}

// GET /stocks/performance-moughataa?produitId=xxx
async function performanceMoughataa(req, res) {
  const { etablissementId, role } = req.utilisateur;
  const { produitId } = req.query;
  const modeGlobal = !produitId;

  let moughataas;
  if (role === "ADMIN") {
    moughataas = await prisma.etablissement.findMany({
      where: { type: "GAS_MOUGHATAA" },
      include: { moughataa: true },
    });
  } else if (role === "GESTIONNAIRE_DRS" || role === "DIRECTEUR_DRS") {
    const etablissement = await prisma.etablissement.findUnique({ where: { id: etablissementId } });
    moughataas = await prisma.etablissement.findMany({
      where: { type: "GAS_MOUGHATAA", drsId: etablissement.drsId },
      include: { moughataa: true },
    });
  } else {
    return res.status(403).json({ erreur: "Cette vue n'est pas disponible pour ton rôle." });
  }

  function extraireValeur(map) {
    if (modeGlobal) return Object.values(map).reduce((acc, v) => acc + v, 0);
    return map[produitId] || 0;
  }

  const resultat = [];
  for (const m of moughataas) {
    const dmmMap = await cmmParProduit(m.id, "BL");
    const dmm = extraireValeur(dmmMap);

    const formationsSanitaires = await prisma.etablissement.findMany({
      where: { type: "FORMATION_SANITAIRE", moughataaId: m.moughataaId },
    });

    let sommeCmmFs = 0;
    for (const fs of formationsSanitaires) {
      const cmmFsMap = await cmmParProduit(fs.id, "DISPENSATION");
      sommeCmmFs += extraireValeur(cmmFsMap);
    }

    resultat.push({
      nom: m.moughataa?.nom || m.nom,
      dmm: Math.round(dmm * 100) / 100,
      sommeCmmFs: Math.round(sommeCmmFs * 100) / 100,
      ecart: Math.round((dmm - sommeCmmFs) * 100) / 100,
    });
  }

  resultat.sort((a, b) => Math.abs(b.ecart) - Math.abs(a.ecart));

  return res.json({ mode: modeGlobal ? "global" : "produit", lignes: resultat });
}

module.exports = {
  listerStocks,
  calculerStatut,
  selectionnerLotFEFO,
  stockReseau,
  entreeStock,
  enregistrerDispensation,
  rapportDispensations,
  calculerCmm,
  calculerCommandeSuggereePourEtablissement,
  commandeSuggeree,
  croisementStock,
  perimetreEtablissementIds,
  recalculerStatutStock,
  cmmParProduit,
  performanceMoughataa,
  creerOuIncrementerLot,
  dmmPropre,
  justifierStock,
  justificationsRequises,
  historiqueJustifications,
  produitsNonJustifies,
};
