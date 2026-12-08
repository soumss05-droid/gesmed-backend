const prisma = require("../config/prisma");
const { hashPassword } = require("../utils/hash");
const { recalculerStatutStock } = require("./stocks.controller");

// Rôles rattachables à un établissement (l'Admin système, lui, n'est pas un
// rôle de cette liste : c'est le booléen estAdminSysteme sur Utilisateur,
// indépendant de tout établissement).
const ROLES_DISPONIBLES = [
  "GESTIONNAIRE_CAMEC",
  "GESTIONNAIRE_DRS",
  "DIRECTEUR_DRS",
  "GAS_MOUGHATAA",
  "MEDECIN_CHEF_MOUGHATAA",
  "GAS_PROGRAMME_NATIONAL",
  "FORMATION_SANITAIRE",
  "MEDECIN_CHEF_CENTRE",
  "RESPONSABLE_FORMATION_SANITAIRE",
  "AUDITEUR",
];

// Niveaux possibles d'une formation sanitaire (champ facultatif).
const NIVEAUX_FOSA = [
  "HOPITAL",
  "CS_MOUGHATAA",
  "CS_SECONDAIRE",
  "PS_PRINCIPAL",
  "PS_SECONDAIRE",
  "UNITE",
  "AUTRE",
];

function niveauInvalide(niveau) {
  return niveau !== undefined && niveau !== null && niveau !== "" && !NIVEAUX_FOSA.includes(niveau);
}

// GET /admin/drs — liste des DRS (pour les menus déroulants)
async function listerDrs(req, res) {
  const drs = await prisma.drs.findMany({ orderBy: { nom: "asc" } });
  return res.json(drs);
}

// POST /admin/drs
// Body : { nom, code }
async function creerDrs(req, res) {
  const { nom, code } = req.body;
  if (!nom || !code) {
    return res.status(400).json({ erreur: "Nom et code requis." });
  }
  try {
    const drs = await prisma.drs.create({ data: { nom, code } });
    return res.status(201).json(drs);
  } catch (err) {
    if (err.code === "P2002") {
      return res.status(409).json({ erreur: "Ce code de DRS est déjà utilisé." });
    }
    throw err;
  }
}

// GET /admin/programmes — liste des programmes (pour les menus déroulants,
// notamment pour créer un GAS Programme national ou un produit).
async function listerProgrammes(req, res) {
  const programmes = await prisma.programme.findMany({ orderBy: { nom: "asc" } });
  return res.json(programmes);
}

// GET /admin/roles — liste des rôles rattachables à un établissement.
async function listerRoles(req, res) {
  return res.json(ROLES_DISPONIBLES);
}

// GET /admin/etablissements — liste de tous les établissements (pour les menus déroulants)
async function listerEtablissements(req, res) {
  const etablissements = await prisma.etablissement.findMany({
    include: { drs: true, moughataa: true, programme: true },
    orderBy: { nom: "asc" },
  });
  return res.json(etablissements);
}

// POST /admin/moughataa
// Body : { nom, drsId }
async function creerMoughataa(req, res) {
  const { nom, drsId } = req.body;
  if (!nom || !drsId) {
    return res.status(400).json({ erreur: "Nom et DRS requis." });
  }
  const moughataa = await prisma.moughataa.create({ data: { nom, drsId } });
  return res.status(201).json(moughataa);
}

// POST /admin/etablissements
// Body : { nom, type, aStockPhysique, drsId?, moughataaId?, programmeId?, adresse? }
// programmeId est pertinent uniquement pour un établissement de type
// GAS_PROGRAMME_NATIONAL (chaque GAS Programme national gère un seul programme).
async function creerEtablissement(req, res) {
  const { nom, type, aStockPhysique, drsId, moughataaId, programmeId, adresse, approvisionnementDirectCamec, niveau } = req.body;

  if (!nom || !type) {
    return res.status(400).json({ erreur: "Nom et type requis." });
  }

  if (niveauInvalide(niveau)) {
    return res.status(400).json({ erreur: `Niveau inconnu. Valeurs possibles : ${NIVEAUX_FOSA.join(", ")}.` });
  }

  const etablissement = await prisma.etablissement.create({
    data: {
      nom,
      type,
      aStockPhysique: !!aStockPhysique,
      drsId: drsId || null,
      moughataaId: moughataaId || null,
      programmeId: programmeId || null,
      adresse: adresse || null,
      approvisionnementDirectCamec: !!approvisionnementDirectCamec,
      niveau: niveau || null,
    },
  });

  return res.status(201).json(etablissement);
}

// PATCH /admin/etablissements/:id
// Body : n'importe quel sous-ensemble des mêmes champs que la création, pour
// corriger une fiche existante (ex. rattacher un DRS oublié à la création).
async function modifierEtablissement(req, res) {
  const { id } = req.params;
  const { nom, type, aStockPhysique, drsId, moughataaId, programmeId, adresse, actif, approvisionnementDirectCamec, niveau, latitude, longitude } = req.body;

  const donnees = {};
  if (nom !== undefined) donnees.nom = nom;
  if (type !== undefined) donnees.type = type;
  if (aStockPhysique !== undefined) donnees.aStockPhysique = !!aStockPhysique;
  if (drsId !== undefined) donnees.drsId = drsId || null;
  if (moughataaId !== undefined) donnees.moughataaId = moughataaId || null;
  if (programmeId !== undefined) donnees.programmeId = programmeId || null;
  if (adresse !== undefined) donnees.adresse = adresse || null;
  if (latitude !== undefined || longitude !== undefined) {
    const vide = (v) => v === undefined || v === null || String(v).trim() === "";
    const lat = vide(latitude) ? null : Number(String(latitude).replace(",", "."));
    const lon = vide(longitude) ? null : Number(String(longitude).replace(",", "."));
    const incomplet = (lat === null) !== (lon === null);
    const horsLimites = lat !== null && (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180);
    if (incomplet || horsLimites) {
      return res.status(400).json({ erreur: "Coordonn\u00e9es GPS invalides : latitude et longitude doivent \u00eatre deux nombres, ou rester vides toutes les deux." });
    }
    donnees.latitude = lat;
    donnees.longitude = lon;
  }
  if (actif !== undefined) donnees.actif = !!actif;
  if (approvisionnementDirectCamec !== undefined) donnees.approvisionnementDirectCamec = !!approvisionnementDirectCamec;
  if (niveau !== undefined) {
    if (niveauInvalide(niveau)) {
      return res.status(400).json({ erreur: `Niveau inconnu. Valeurs possibles : ${NIVEAUX_FOSA.join(", ")}.` });
    }
    donnees.niveau = niveau || null;
  }

  try {
    const etablissement = await prisma.etablissement.update({ where: { id }, data: donnees });
    return res.json(etablissement);
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ erreur: "Établissement introuvable." });
    }
    throw err;
  }
}

// POST /admin/utilisateurs
// Body : { nomComplet, identifiant, motDePasse, telephone?, estAdminSysteme? }
async function creerUtilisateur(req, res) {
  const { nomComplet, identifiant, motDePasse, telephone, estAdminSysteme } = req.body;

  if (!nomComplet || !identifiant || !motDePasse) {
    return res.status(400).json({ erreur: "Nom complet, identifiant et mot de passe requis." });
  }

  const motDePasseHash = await hashPassword(motDePasse);

  try {
    const utilisateur = await prisma.utilisateur.create({
      data: {
        nomComplet,
        identifiant,
        motDePasseHash,
        telephone: telephone || null,
        estAdminSysteme: !!estAdminSysteme,
      },
    });
    return res.status(201).json({
      id: utilisateur.id,
      nomComplet: utilisateur.nomComplet,
      identifiant: utilisateur.identifiant,
      estAdminSysteme: utilisateur.estAdminSysteme,
    });
  } catch (err) {
    if (err.code === "P2002") {
      return res.status(409).json({ erreur: "Cet identifiant est déjà utilisé." });
    }
    throw err;
  }
}

// PATCH /admin/utilisateurs/:id
// Body : n'importe quel sous-ensemble de { nomComplet, telephone, actif,
// estAdminSysteme, motDePasse }. motDePasse, s'il est fourni, réinitialise
// le mot de passe (ré-haché) — sinon inchangé.
async function modifierUtilisateur(req, res) {
  const { id } = req.params;
  const { nomComplet, identifiant, telephone, actif, estAdminSysteme, motDePasse } = req.body;

  const donnees = {};
  if (nomComplet !== undefined) donnees.nomComplet = nomComplet;
  if (identifiant !== undefined) donnees.identifiant = identifiant;
  if (telephone !== undefined) donnees.telephone = telephone || null;
  if (actif !== undefined) donnees.actif = !!actif;
  if (estAdminSysteme !== undefined) donnees.estAdminSysteme = !!estAdminSysteme;
  if (motDePasse) donnees.motDePasseHash = await hashPassword(motDePasse);

  try {
    const utilisateur = await prisma.utilisateur.update({ where: { id }, data: donnees });
    return res.json({
      id: utilisateur.id,
      nomComplet: utilisateur.nomComplet,
      identifiant: utilisateur.identifiant,
      actif: utilisateur.actif,
      estAdminSysteme: utilisateur.estAdminSysteme,
    });
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ erreur: "Utilisateur introuvable." });
    }
    if (err.code === "P2002") {
      return res.status(409).json({ erreur: "Cet identifiant est déjà utilisé." });
    }
    throw err;
  }
}

// POST /admin/utilisateurs/:id/rattachements
// Body : { etablissementId, role }
async function rattacherUtilisateur(req, res) {
  const { id } = req.params;
  const { etablissementId, role } = req.body;

  if (!etablissementId || !role) {
    return res.status(400).json({ erreur: "Établissement et rôle requis." });
  }
  if (!ROLES_DISPONIBLES.includes(role)) {
    return res.status(400).json({ erreur: `Rôle inconnu. Valeurs possibles : ${ROLES_DISPONIBLES.join(", ")}.` });
  }

  try {
    const rattachement = await prisma.userEtablissement.create({
      data: { utilisateurId: id, etablissementId, role },
    });
    return res.status(201).json(rattachement);
  } catch (err) {
    if (err.code === "P2002") {
      return res.status(409).json({ erreur: "Cet utilisateur est déjà rattaché à cet établissement." });
    }
    throw err;
  }
}

// DELETE /admin/utilisateurs/:id/rattachements/:rattachementId
// Retire un rattachement (ex. l'utilisateur change de poste). Ne supprime
// jamais le compte lui-même, juste ce lien établissement/rôle précis.
async function retirerRattachement(req, res) {
  const { rattachementId } = req.params;

  try {
    await prisma.userEtablissement.delete({ where: { id: rattachementId } });
    return res.status(204).send();
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ erreur: "Rattachement introuvable." });
    }
    throw err;
  }
}

// GET /admin/utilisateurs — liste des utilisateurs avec leurs rattachements
async function listerUtilisateurs(req, res) {
  const utilisateurs = await prisma.utilisateur.findMany({
    include: { etablissements: { include: { etablissement: true } } },
    orderBy: { nomComplet: "asc" },
  });
  return res.json(utilisateurs);
}

// GET /admin/notifications — vue nationale de toutes les notifications,
// tous établissements confondus, avec le destinataire et l'auteur visibles.
// Seul l'Admin système, non rattaché à un établissement précis, a besoin de
// cette vue globale (les autres rôles consultent /notifications, limitée à
// leur propre établissement).
async function listerToutesNotifications(req, res) {
  const notifications = await prisma.notification.findMany({
    orderBy: { createdAt: "desc" },
    include: {
      etablissement: { select: { nom: true } },
      etablissementAuteur: { select: { nom: true } },
      requisition: { select: { id: true, statut: true } },
      produit: { select: { id: true, nom: true } },
    },
    take: 200,
  });
  return res.json(notifications);
}

// GET /admin/moughataa — liste des Moughataa (pour les menus déroulants)
async function listerMoughataa(req, res) {
  const moughataas = await prisma.moughataa.findMany({
    include: { drs: { select: { nom: true } } },
    orderBy: { nom: "asc" },
  });
  return res.json(moughataas);
}

// GET /admin/stocks — vue nationale de tous les lots en stock (quantité >
// 0), tous établissements confondus, pour permettre à l'Admin de filtrer
// par produit, par date de péremption, ou par niveau (type d'établissement).
async function listerTousLesLots(req, res) {
  const lots = await prisma.lot.findMany({
    where: { quantite: { gt: 0 } },
    include: {
      produit: { select: { id: true, nom: true, categorie: true, programme: { select: { id: true, nom: true } } } },
      etablissement: {
        select: {
          id: true,
          nom: true,
          type: true,
          drs: { select: { nom: true } },
          moughataa: { select: { nom: true, drs: { select: { nom: true } } } },
        },
      },
    },
    orderBy: { datePeremption: "asc" },
  });
  return res.json(lots);
}

// DELETE /admin/drs/:id
// Supprime une DRS uniquement si aucun établissement ni Moughataa n'y est
// rattaché — sinon la contrainte de clé étrangère de la base l'empêchera de
// toute façon, mais on donne un message clair plutôt qu'une erreur brute.
async function supprimerDrs(req, res) {
  const { id } = req.params;

  try {
    await prisma.drs.delete({ where: { id } });
    return res.status(204).send();
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ erreur: "DRS introuvable." });
    }
    if (err.code === "P2003") {
      return res.status(409).json({
        erreur: "Impossible de supprimer cette DRS : des établissements ou Moughataa y sont encore rattachés.",
      });
    }
    throw err;
  }
}

// POST /admin/recalculer-statuts-stock
// Correction unique, à lancer une seule fois : recalcule le statut (rupture,
// sous seuil, normal, surstock) de TOUS les stocks existants en base, à
// partir de leur quantité et de leurs seuils réels. Nécessaire car un bug
// désormais corrigé empêchait le statut d'être recalculé après un
// changement de quantité — certains stocks anciens sont donc restés figés
// sur une valeur périmée (ex. "Rupture" malgré une quantité largement
// positive). Les futurs changements de stock, eux, se corrigent déjà tout
// seuls via recalculerStatutStock, appelée à chaque mouvement.
async function recalculerTousLesStatutsStock(req, res) {
  const stocks = await prisma.stock.findMany();

  let corriges = 0;
  for (const stock of stocks) {
    const avant = { statut: stock.statut, seuilMin: stock.seuilMin, seuilMax: stock.seuilMax };
    const apres = await recalculerStatutStock(stock.produitId, stock.etablissementId);
    if (
      apres &&
      (apres.statut !== avant.statut || apres.seuilMin !== avant.seuilMin || apres.seuilMax !== avant.seuilMax)
    ) {
      corriges += 1;
    }
  }

  return res.json({ message: `Correction terminée : ${corriges} stock(s) corrigé(s) sur ${stocks.length} au total.` });
}

// POST /admin/reconcilier-stocks-lots
// Correction ponctuelle : recale la quantité agrégée de chaque stock
// (quantiteTotale) sur la somme réelle de ses lots en base — nécessaire
// suite à la découverte d'un écart entre les deux (ex. Amoxicilline à un
// GAS Moughataa : 1826 affiché vs 426 réellement dans les lots). Cet écart
// provoquait une double conséquence : la validation d'une réquisition
// croyait avoir plus de stock que la réalité (calcul de répartition faussé,
// notification annonçant une quantité qui ne pouvait pas être réellement
// livrée), et le produit disparaissait purement et simplement du bordereau
// de livraison généré, faute de lot physique suffisant pour le couvrir. Le
// bug de code à l'origine (décrémentation du stock sur la quantité demandée
// plutôt que réellement prélevée dans les lots) est désormais corrigé, donc
// cette correction n'a besoin d'être lancée qu'une seule fois pour rattraper
// les données existantes.
async function reconcilierStocksAvecLots(req, res) {
  const stocks = await prisma.stock.findMany();

  let corriges = 0;
  const detail = [];
  for (const stock of stocks) {
    const lots = await prisma.lot.findMany({
      where: { produitId: stock.produitId, etablissementId: stock.etablissementId },
      select: { quantite: true },
    });
    const sommeReelle = lots.reduce((acc, l) => acc + l.quantite, 0);

    if (sommeReelle !== stock.quantiteTotale) {
      const etablissement = await prisma.etablissement.findUnique({
        where: { id: stock.etablissementId },
        select: { nom: true },
      });
      const produit = await prisma.produit.findUnique({ where: { id: stock.produitId }, select: { nom: true } });
      detail.push({
        etablissement: etablissement?.nom,
        produit: produit?.nom,
        avant: stock.quantiteTotale,
        apres: sommeReelle,
      });

      await prisma.stock.update({
        where: { produitId_etablissementId: { produitId: stock.produitId, etablissementId: stock.etablissementId } },
        data: { quantiteTotale: sommeReelle },
      });
      await recalculerStatutStock(stock.produitId, stock.etablissementId);
      corriges += 1;
    }
  }

  return res.json({
    message: `Réconciliation terminée : ${corriges} stock(s) corrigé(s) sur ${stocks.length} au total.`,
    detail,
  });
}

// PATCH /admin/drs/:id
// Body : { nom?, code?, actif? }
async function modifierDrs(req, res) {
  const { id } = req.params;
  const { nom, code, actif } = req.body;

  const donnees = {};
  if (nom !== undefined) donnees.nom = nom;
  if (code !== undefined) donnees.code = code;
  if (actif !== undefined) donnees.actif = !!actif;

  try {
    const drs = await prisma.drs.update({ where: { id }, data: donnees });
    return res.json(drs);
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ erreur: "DRS introuvable." });
    }
    if (err.code === "P2002") {
      return res.status(409).json({ erreur: "Ce code de DRS est déjà utilisé." });
    }
    throw err;
  }
}

// PATCH /admin/moughataa/:id
// Body : { nom?, drsId? }
async function modifierMoughataa(req, res) {
  const { id } = req.params;
  const { nom, drsId } = req.body;

  const donnees = {};
  if (nom !== undefined) donnees.nom = nom;
  if (drsId !== undefined) donnees.drsId = drsId;

  try {
    const moughataa = await prisma.moughataa.update({ where: { id }, data: donnees });
    return res.json(moughataa);
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ erreur: "Moughataa introuvable." });
    }
    throw err;
  }
}

// DELETE /admin/moughataa/:id
// Supprime une Moughataa uniquement si aucun établissement (GAS Moughataa,
// formation sanitaire) n'y est rattaché — sinon message clair plutôt qu'une
// erreur brute de contrainte de clé étrangère.
async function supprimerMoughataa(req, res) {
  const { id } = req.params;

  try {
    await prisma.moughataa.delete({ where: { id } });
    return res.status(204).send();
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ erreur: "Moughataa introuvable." });
    }
    if (err.code === "P2003") {
      return res.status(409).json({
        erreur: "Impossible de supprimer cette Moughataa : des établissements y sont encore rattachés.",
      });
    }
    throw err;
  }
}

// DELETE /admin/etablissements/:id
// Supprime un établissement uniquement s'il n'a plus aucune dépendance
// (stocks, lots, réquisitions, rattachements utilisateur, etc.) — sinon
// message clair plutôt qu'une erreur brute de contrainte de clé étrangère.
// Pour un établissement qui a déjà été utilisé, préférer la désactivation
// (actif: false) plutôt que la suppression.
async function supprimerEtablissement(req, res) {
  const { id } = req.params;

  try {
    await prisma.etablissement.delete({ where: { id } });
    return res.status(204).send();
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ erreur: "Établissement introuvable." });
    }
    if (err.code === "P2003") {
      return res.status(409).json({
        erreur: "Impossible de supprimer cet établissement : des données (stocks, réquisitions, utilisateurs rattachés...) y sont encore liées. Désactive-le plutôt.",
      });
    }
    throw err;
  }
}

module.exports = {
  listerDrs,
  creerDrs,
  listerProgrammes,
  listerRoles,
  listerEtablissements,
  creerMoughataa,
  creerEtablissement,
  modifierEtablissement,
  creerUtilisateur,
  modifierUtilisateur,
  rattacherUtilisateur,
  retirerRattachement,
  listerUtilisateurs,
  listerToutesNotifications,
  listerMoughataa,
  listerTousLesLots,
  supprimerDrs,
  recalculerTousLesStatutsStock,
  reconcilierStocksAvecLots,
  modifierDrs,
  modifierMoughataa,
  supprimerMoughataa,
  supprimerEtablissement,
};