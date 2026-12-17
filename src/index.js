require("dotenv").config();
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
require("express-async-errors"); // Fait en sorte qu'une erreur dans une fonction async d'une route (ex. Prisma qui échoue) passe automatiquement par le middleware d'erreurs ci-dessous, au lieu de faire planter tout le serveur.

const authRoutes = require("./routes/auth.routes");
const stocksRoutes = require("./routes/stocks.routes");
const destructionsRoutes = require("./routes/destructions.routes");
const verrouillageRoutes = require("./routes/verrouillage.routes");
const requisitionsRoutes = require("./routes/requisitions.routes");
const distributionRoutes = require("./routes/distribution.routes");
const ecartsRoutes = require("./routes/ecarts.routes");
const rapportsRoutes = require("./routes/rapports.routes");
const produitsRoutes = require("./routes/produits.routes");
const adminRoutes = require("./routes/admin.routes");
const inventairesRoutes = require("./routes/inventaires.routes");
const notificationsRoutes = require("./routes/notifications.routes");
const equipeRoutes = require("./routes/equipe.routes");
const journalEquipeRoutes = require("./routes/journalEquipe.routes");
const offreServiceRoutes = require("./routes/offreService.routes"); // offre de service
const validationOffreRoutes = require("./routes/validationOffre.routes"); // validation offre
const couvertureRoutes = require("./routes/couverture.routes"); // indicateurs de couverture
const offreServiceConfigRoutes = require("./routes/offreServiceConfig.routes"); // config offre

const app = express();

// Derriere le proxy de Render : necessaire pour connaitre la vraie adresse du visiteur.
app.set("trust proxy", 1);

// Securite : en-tetes HTTP de protection.
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));

// Securite : seuls les sites autorises peuvent appeler l'API depuis un navigateur.
// Liste modifiable dans Render avec la variable CORS_ORIGINS (adresses separees par des virgules).
const originesAutorisees = (
  process.env.CORS_ORIGINS ||
  "https://sygims-1ams.onrender.com,http://localhost:5173,http://localhost:4173"
)
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);
app.use(
  cors({
    origin(origin, rappel) {
      // Pas d'en-tete Origin (controle de sante, outils serveur) : autorise.
      if (!origin || originesAutorisees.includes(origin)) return rappel(null, true);
      return rappel(null, false);
    },
  })
);
app.use(express.json());

app.get("/health", (req, res) => res.json({ statut: "ok" }));

// Securite : limite les tentatives de connexion (seuls les echecs sont comptes).
const limiteurAuth = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) =>
    res.status(429).json({ erreur: "Trop de tentatives de connexion. R\u00e9essayez dans 15 minutes." }),
});
app.use("/auth", limiteurAuth);
app.use("/auth", authRoutes);
app.use("/stocks", stocksRoutes);
app.use("/stocks", destructionsRoutes);
app.use("/verrouillage", verrouillageRoutes);
app.use("/requisitions", requisitionsRoutes);
app.use("/distribution", distributionRoutes);
app.use("/ecarts", ecartsRoutes);
app.use("/rapports", rapportsRoutes);
app.use("/produits", produitsRoutes);
app.use("/admin", adminRoutes);
app.use("/inventaires", inventairesRoutes);
app.use("/notifications", notificationsRoutes);
app.use("/equipe", equipeRoutes);
app.use("/journal-equipe", journalEquipeRoutes);
app.use("/offre-service", offreServiceRoutes); // offre de service
app.use("/offre-validation", validationOffreRoutes); // validation offre
app.use("/couverture-offre", couvertureRoutes); // indicateurs de couverture
app.use("/offre-service-config", offreServiceConfigRoutes); // config offre

// Gestion simple des erreurs non prévues.
app.use((err, req, res, next) => {
  console.error(err);
  const messagePourClient =
    err.code === "P1001" || /Can't reach database server/.test(err.message || "")
      ? "Connexion à la base de données momentanément indisponible. Réessaie dans quelques secondes."
      : "Une erreur inattendue est survenue.";
  res.status(503).json({ erreur: messagePourClient });
});

// Filet de sécurité final : si une erreur asynchrone échappe malgré tout au
// middleware ci-dessus (ex. hors d'une requête HTTP), on la journalise sans
// jamais arrêter le processus — le serveur reste actif pour toutes les
// autres requêtes en cours.
process.on("unhandledRejection", (raison) => {
  console.error("Promesse rejetée non gérée :", raison);
});
process.on("uncaughtException", (erreur) => {
  console.error("Exception non interceptée :", erreur);
});

const { demarrerRecalculQuotidien } = require("./jobs/recalculStatuts");
const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  demarrerRecalculQuotidien();
  console.log(`API SYGIMS démarrée sur le port ${PORT}`);
});