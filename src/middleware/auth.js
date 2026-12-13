const jwt = require("jsonwebtoken");

function authentifier(req, res, next) {
  const enTete = req.headers.authorization;

  if (!enTete || !enTete.startsWith("Bearer ")) {
    return res.status(401).json({ erreur: "Authentification requise." });
  }

  const token = enTete.split(" ")[1];

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    // payload attendu : { utilisateurId, etablissementId, role }
    req.utilisateur = payload;
    if ((payload.role === "MEDECIN_CHEF_CENTRE" || payload.role === "RESPONSABLE_FORMATION_SANITAIRE") && ["GET", "HEAD", "OPTIONS"].indexOf(req.method) < 0 && req.originalUrl.indexOf("/auth/") < 0 && req.originalUrl.indexOf("/stocks/annulations/") < 0 && !(req.method === "POST" && /\/requisitions\/[^/]+\/decision/.test(req.originalUrl)) && !(payload.role === "RESPONSABLE_FORMATION_SANITAIRE" && req.originalUrl.indexOf("/offre-validation/") >= 0)) {
      return res.status(403).json({ erreur: "Ton r\u00f4le est en consultation seule." });
    }
    next();
  } catch (erreur) {
    return res.status(401).json({ erreur: "Session invalide ou expirée, reconnecte-toi." });
  }
}

module.exports = { authentifier };
