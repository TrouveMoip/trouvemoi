// Synonymes de recherche par métier / commerce.
// words : mots ou expressions que les clients tapent ; stems : radicaux présents dans les noms de métiers, catégories ou descriptions.
// Tout est écrit en minuscules, sans accents.
const GROUPS = [
  // Beauté & mode
  { words: ["coiffeur", "coiffeuse", "coiffure", "salon", "barbier", "barber", "barbershop", "tresseuse", "tresses", "tresse", "natte", "nattes", "perruque", "mèches", "meches", "brushing", "locks", "dreadlocks"], stems: ["coiff", "barber", "tresse", "meche", "salon de"] },
  { words: ["beaute", "esthetique", "esthéticienne", "estheticienne", "maquilleuse", "maquillage", "makeup", "soins du visage", "epilation", "spa"], stems: ["beaute", "esthet", "manucure", "massage", "bien-etre"] },
  { words: ["manucure", "pedicure", "ongles", "vernis", "nail", "faux ongles"], stems: ["manucure", "pedicure", "beaute"] },
  { words: ["massage", "masseur", "masseuse", "relaxation", "detente", "bien-etre", "bien etre"], stems: ["massage", "bien-etre", "kinesi"] },
  { words: ["couturier", "couturiere", "couture", "tailleur", "stylisme", "styliste", "modeliste", "retouche", "retouches", "confection", "pagne", "pagnes", "habits", "vetements sur mesure", "sur mesure"], stems: ["coutur", "confection", "tailleur", "broder"] },
  { words: ["brodeur", "broderie", "brodeuse"], stems: ["broder", "coutur"] },
  { words: ["teinturier", "teinturerie", "pressing", "blanchisserie", "blanchisseur", "repassage", "laverie", "nettoyage a sec", "lessive"], stems: ["teintur", "pressing", "blanchisser"] },
  { words: ["cosmetique", "cosmetiques", "parfum", "parfums", "parfumerie", "creme", "cremes", "maquillage"], stems: ["cosmet", "parfum", "beaute"] },
  { words: ["bijou", "bijoux", "bijoutier", "bijouterie", "orfevre", "or", "argent", "collier", "bague"], stems: ["bijou", "orfev"] },
  { words: ["sac", "sacs", "maroquinerie", "maroquinier", "chaussure", "chaussures", "cordonnier", "sandales", "souliers"], stems: ["maroquin", "chaussure", "sacs"] },
  { words: ["vetement", "vetements", "friperie", "habits", "prêt-à-porter", "pret a porter", "mode"], stems: ["vetement", "boutique"] },

  // Bâtiment & artisanat
  { words: ["macon", "maconnerie", "batisseur", "batiment", "construction", "chantier", "beton", "parpaing", "briques", "ferrailleur", "coffreur"], stems: ["macon", "construct", "batiment", "beton", "btp", "coffreur", "ferrailleur"] },
  { words: ["plombier", "plomberie", "sanitaire", "robinet", "tuyau", "tuyauterie", "fuite", "chauffe-eau", "wc", "douche", "canalisation"], stems: ["plomb", "sanitaire"] },
  { words: ["electricien", "electricite", "electrique", "courant", "cablage", "installation electrique", "branchement", "panne de courant", "ampoule", "tableau electrique"], stems: ["electric", "cablage"] },
  { words: ["menuisier", "menuiserie", "bois", "ebeniste", "ebenisterie", "meuble", "meubles", "charpentier", "charpente", "porte", "fenetre", "lit", "armoire", "table", "chaise"], stems: ["menuis", "bois", "ebenist", "charpent", "meuble"] },
  { words: ["aluminium", "alu", "vitrier", "vitrerie", "vitre", "vitres", "miroir", "baie vitree"], stems: ["aluminium", "vitr"] },
  { words: ["peintre", "peinture", "peindre", "badigeon", "enduit", "ravalement", "decor mural"], stems: ["peint", "peintur"] },
  { words: ["carreleur", "carrelage", "carreau", "carreaux", "faience", "dallage", "sol"], stems: ["carrel"] },
  { words: ["couvreur", "toiture", "toit", "tole", "toles", "tolier", "bac alu", "etancheite", "gouttiere", "charpente"], stems: ["couvreur", "tolier", "toit", "charpent"] },
  { words: ["soudeur", "soudure", "soudage", "ferronnier", "ferronnerie", "metallier", "metallique", "portail", "grille", "grilles", "fer", "fer forge", "metal", "chaudronnier", "serrurier", "serrurerie"], stems: ["soud", "ferronn", "metall", "fabrication metal", "serrur"] },
  { words: ["geometre", "topographe", "topographie", "bornage", "plan", "cadastre", "terrain"], stems: ["geometre", "topograph"] },
  { words: ["architecte", "architecture", "plans", "maquette", "dessinateur"], stems: ["architect", "etude du batiment"] },
  { words: ["forage", "forreur", "puits", "pompe", "pompes", "eau", "hydraulique", "adduction"], stems: ["forage", "pompe"] },
  { words: ["decorateur", "decoration", "deco", "amenagement", "interieur", "design interieur", "faux plafond", "staff", "platre", "platrier"], stems: ["decor", "amenagement"] },
  { words: ["paysagiste", "paysagisme", "jardinier", "jardinage", "jardin", "pelouse", "gazon", "espaces verts", "tondeuse", "elagage", "horticulteur", "fleuriste", "fleurs", "pepinieriste", "pepiniere", "plantes"], stems: ["paysag", "jardin", "espaces verts", "horticult", "pepinier", "floral"] },
  { words: ["ascenseur", "ascensoriste", "elevateur"], stems: ["ascensor"] },
  { words: ["domotique", "domoticien", "maison connectee", "alarme", "camera", "videosurveillance", "vidéosurveillance"], stems: ["domotic", "securite", "reseau"] },
  { words: ["solaire", "photovoltaique", "panneau solaire", "panneaux solaires", "energie renouvelable", "onduleur", "batterie solaire", "installateur solaire"], stems: ["photovolt", "energies renouvelables"] },
  { words: ["climatisation", "clim", "climatiseur", "froid", "frigoriste", "frigo", "refrigerateur", "refrigeration", "congelateur", "split"], stems: ["clim", "froid", "frigor", "refrigerateur"] },
  { words: ["potier", "poterie", "ceramiste", "ceramique", "argile", "terre cuite"], stems: ["potier", "ceramist"] },
  { words: ["sculpteur", "sculpture", "statue", "statues", "bois sculpte", "artisan d'art", "artisanat"], stems: ["sculpt", "artisan"] },
  { words: ["vannier", "vannerie", "paniers", "panier", "osier", "raphia", "tisserand", "tissage", "tisserande", "kente"], stems: ["vannier", "tisserand"] },
  { words: ["fondeur", "bronze", "fonderie", "laiton"], stems: ["fondeur", "bronze"] },

  // Automobile & transport
  { words: ["mecanicien", "mecanique", "garagiste", "garage", "reparation auto", "reparation voiture", "depannage", "depanneur", "voiture", "automobile", "auto", "vehicule", "vehicules", "moteur", "embrayage", "frein", "freins", "amortisseur"], stems: ["mecani", "garage", "automobile", "depannage"] },
  { words: ["moto", "motos", "motocyclette", "zem", "zemidjan", "zemidjan", "taxi-moto", "taxi moto", "engin", "scooter"], stems: ["moto", "zemidjan"] },
  { words: ["electricien auto", "electricite auto", "batterie", "batteries", "alternateur", "demarreur"], stems: ["auto-electricite", "electricien automobile", "batteries"] },
  { words: ["carrosserie", "carrossier", "tolerie", "debosselage", "peinture auto", "redressage"], stems: ["carrosser", "tolier"] },
  { words: ["vidange", "huile", "lubrifiant", "lubrifiants", "graissage", "changement d'huile"], stems: ["vidange", "lubrifiant"] },
  { words: ["pneu", "pneus", "vulcanisateur", "vulcanisation", "crevaison", "gonflage", "roue", "roues", "jante"], stems: ["pneu", "vulcanis"] },
  { words: ["lavage", "lavage auto", "lavage voiture", "nettoyage voiture", "car wash", "lavage moto", "station de lavage"], stems: ["lavage"] },
  { words: ["diagnostic", "valise", "controle technique", "visite technique", "expertise auto"], stems: ["diagnostic", "controleur technique"] },
  { words: ["pieces detachees", "pieces auto", "pieces moto", "piece", "accessoires auto"], stems: ["pieces detachees"] },
  { words: ["auto-ecole", "auto ecole", "permis", "permis de conduire", "conduite", "code de la route", "moniteur"], stems: ["auto-ecole"] },
  { words: ["chauffeur", "taxi", "vtc", "conducteur", "transport", "transporteur", "bus", "car", "gare routiere", "autocar", "interurbain", "voyage"], stems: ["chauffeur", "taxi", "transport", "gare routiere", "voyage"] },
  { words: ["location", "loueur", "louer", "location voiture", "location de voiture", "location vehicule", "location moto"], stems: ["location", "loueur"] },
  { words: ["livreur", "livraison", "coursier", "course", "colis", "expedition", "messagerie", "delivery", "dispatch"], stems: ["livr", "coursier"] },
  { words: ["demenagement", "demenageur", "deplacement", "camion", "manutention", "transfert de meubles"], stems: ["demenag"] },
  { words: ["fret", "transit", "transitaire", "douane", "import", "export", "cargo", "conteneur"], stems: ["fret", "transit"] },
  { words: ["station-service", "station service", "essence", "carburant", "gasoil", "pompe a essence"], stems: ["station-service"] },
  { words: ["vente de vehicules", "vendeur de voitures", "concessionnaire", "occasion", "achat voiture", "achat vehicule"], stems: ["vente de vehicules"] },

  // Numérique & tech
  { words: ["informaticien", "informatique", "ordinateur", "ordinateurs", "pc", "laptop", "portable", "depannage informatique", "reseau", "maintenance informatique", "imprimante", "virus"], stems: ["informati", "reseau", "maintenance"] },
  { words: ["telephone", "telephones", "smartphone", "smartphones", "portable", "gsm", "ecran casse", "reparation telephone", "iphone", "samsung", "tecno", "itel", "android", "apple"], stems: ["telephone", "apple", "reparation"] },
  { words: ["electronique", "electronicien", "television", "tele", "tv", "radio", "decodeur", "parabole", "canal+", "canal plus", "canal", "antenne"], stems: ["electronique", "canal+", "parabole"] },
  { words: ["electromenager", "machine a laver", "cuisiniere", "mixeur", "ventilateur", "fer a repasser", "refrigerateur", "frigo"], stems: ["electromenager", "refrigerateur"] },
  { words: ["developpeur", "programmeur", "site web", "site internet", "application", "application mobile", "app", "web", "logiciel", "webmaster", "webdesigner", "developpement"], stems: ["developpeur", "agence web", "informati"] },
  { words: ["graphiste", "graphisme", "logo", "affiche", "flyer", "design", "infographiste", "infographie", "visuel", "identite visuelle", "banniere"], stems: ["graphi", "publicite", "communication"] },
  { words: ["community manager", "reseaux sociaux", "facebook", "instagram", "tiktok", "marketing", "marketing digital", "publicite", "communication", "pub", "sponsoring"], stems: ["community", "marketing", "publicite", "communication"] },
  { words: ["cybercafe", "cyber", "internet", "connexion", "wifi", "impression", "photocopie", "photocopieuse", "scan", "scanner", "reprographie", "saisie", "bureautique"], stems: ["cyber", "photocopie", "secretariat"] },
  { words: ["cybersecurite", "securite informatique", "hacker", "piratage", "donnees", "data", "analyste", "big data", "ia", "intelligence artificielle"], stems: ["cybersecur", "data", "ia"] },
  { words: ["imprimerie", "imprimeur", "impression", "flex", "banderole", "tampon", "carte de visite", "serigraphie", "t-shirt", "flocage"], stems: ["imprimerie", "graphi"] },
  { words: ["photographe", "photographie", "photo", "photos", "studio photo", "shooting", "reportage", "video", "videaste", "cameraman", "filmer", "montage video", "drone", "audiovisuel"], stems: ["photograph", "studio", "audiovisuel"] },
  { words: ["studio d'enregistrement", "enregistrement", "musique", "beat", "beatmaker", "son", "ingenieur du son", "mixage", "clip", "chanson"], stems: ["studio d'enregistrement"] },
  { words: ["traducteur", "traduction", "interprete", "redacteur", "redaction", "ecrivain", "correcteur", "copywriter"], stems: ["traduction", "redaction"] },

  // Santé
  { words: ["medecin", "docteur", "generaliste", "consultation", "clinique", "cabinet medical", "dispensaire", "centre de sante", "sante", "urgences", "urgence"], stems: ["medecin", "medical", "clinique", "sante", "hopital"] },
  { words: ["hopital", "chu", "maternite", "urgences", "urgence"], stems: ["hopital", "clinique"] },
  { words: ["dentiste", "dentaire", "dent", "dents", "carie", "orthodontiste", "appareil dentaire", "chirurgien dentiste"], stems: ["dentiste", "dentaire"] },
  { words: ["pharmacie", "pharmacien", "medicament", "medicaments", "ordonnance", "parapharmacie", "pharmacie de garde"], stems: ["pharmac"] },
  { words: ["infirmier", "infirmiere", "soins infirmiers", "injection", "pansement", "perfusion", "soins a domicile", "aide-soignant", "aide soignant", "aide-soignante"], stems: ["infirmier", "aide-soignant", "soins"] },
  { words: ["sage-femme", "sage femme", "accouchement", "maternite", "grossesse", "prenatal", "suivi de grossesse", "obstetrique"], stems: ["sage-femme"] },
  { words: ["kinesitherapeute", "kine", "kinesitherapie", "reeducation", "physiotherapeute", "physiotherapie", "massage medical"], stems: ["kinesi"] },
  { words: ["opticien", "optique", "lunettes", "lunette", "ophtalmologue", "ophtalmologiste", "yeux", "oeil", "vue", "ophtalmologique"], stems: ["opticien", "ophtalm"] },
  { words: ["laboratoire", "analyses", "analyse", "bilan", "prise de sang", "depistage", "examen", "labo"], stems: ["laboratoire"] },
  { words: ["radiologie", "radio", "radiographie", "echographie", "scanner", "imagerie", "irm"], stems: ["radiolog"] },
  { words: ["dermatologue", "dermatologie", "peau", "acne", "eczema"], stems: ["dermato"] },
  { words: ["veterinaire", "vétérinaire", "veto", "animaux", "chien", "chat", "vaccination animaux", "betail"], stems: ["veterinaire", "animaux"] },
  { words: ["vaccination", "vaccin", "vaccins", "carnet de vaccination"], stems: ["vaccin"] },
  { words: ["toiletteur", "toilettage", "pet-sitter", "pet sitter", "garde d'animaux", "garde de chien"], stems: ["toiletteur", "pet-sitter"] },
  { words: ["secretaire medicale", "secretaire medical"], stems: ["secretaire medical"] },
  { words: ["laborantin", "technicien de laboratoire"], stems: ["laboratoire"] },

  // Restauration, hôtellerie, loisirs
  { words: ["restaurant", "restauration", "resto", "manger", "repas", "plat", "plats", "cuisine", "cantine", "gargote", "buvette", "chez", "cuisine africaine"], stems: ["restaur", "cuisin", "maquis", "cafeteria"] },
  { words: ["fast-food", "fast food", "snack", "burger", "hamburger", "sandwich", "shawarma", "poulet", "frites", "pizza", "pizzeria"], stems: ["fast-food", "pizzeria", "restaur"] },
  { words: ["maquis", "bar", "buvette", "boisson", "boissons", "biere", "vin", "cave", "depot de boissons", "depot", "alcool", "bar-restaurant", "terrasse"], stems: ["maquis", "bar", "boisson", "cave"] },
  { words: ["traiteur", "traiteurs", "cocktail", "buffet", "repas de ceremonie", "plats cuisines", "catering", "service traiteur"], stems: ["traiteur", "cuisin"] },
  { words: ["cuisinier", "cuisiniere", "chef", "chef cuisinier", "cuisine a domicile", "cuistot"], stems: ["cuisinier", "restaur"] },
  { words: ["patisserie", "patissier", "gateau", "gateaux", "tarte", "cake", "anniversaire", "viennoiserie", "beignet"], stems: ["patisser"] },
  { words: ["boulangerie", "boulanger", "pain", "baguette"], stems: ["boulanger"] },
  { words: ["glacier", "glace", "glaces", "creme glacee", "sorbet"], stems: ["glacier"] },
  { words: ["cafeteria", "cafe", "the", "petit-dejeuner", "petit dejeuner", "salon de the"], stems: ["cafeteria", "cafe"] },
  { words: ["hotel", "hotels", "hebergement", "chambre", "chambres", "auberge", "maison d'hotes", "residence", "residence meublee", "appart-hotel", "sejour", "nuitee", "motel", "camping", "gite"], stems: ["hotel", "auberge", "maison d'hotes", "residence", "camping", "hebergement"] },
  { words: ["serveur", "serveuse", "service en salle", "barman", "barmaid", "barista"], stems: ["serveur"] },
  { words: ["receptionniste", "reception", "accueil", "hotesse"], stems: ["receptionniste"] },
  { words: ["discotheque", "boite de nuit", "night club", "nightclub", "club", "dancing", "soiree", "vip"], stems: ["discotheque"] },
  { words: ["piscine", "baignade", "natation", "nager"], stems: ["piscine"] },
  { words: ["salle de sport", "sport", "fitness", "musculation", "gym", "coach sportif", "coach", "entrainement", "crossfit", "salle de gym", "aerobic"], stems: ["sport", "fitness"] },
  { words: ["loisirs", "salle de jeux", "jeux", "jeu", "playstation", "ps5", "ps4", "console", "billard", "jeux video", "divertissement", "parc", "attractions"], stems: ["jeux", "loisirs"] },
  { words: ["guide touristique", "tourisme", "touriste", "visite", "excursion", "safari", "circuit", "agence de voyage", "billet d'avion", "billet avion", "visa", "voyage"], stems: ["guide", "voyage"] },

  // Événementiel
  { words: ["evenement", "evenementiel", "evenements", "organisateur", "organisation", "mariage", "fete", "fetes", "ceremonie", "ceremonies", "anniversaire", "bapteme", "funerailles", "reception", "wedding planner", "event"], stems: ["evenement", "ceremonie", "fete", "salle de reception"] },
  { words: ["dj", "disc jockey", "sono", "sonorisation", "musique", "animation", "animateur", "mc", "maitre de ceremonie", "orchestre", "groupe", "live", "boite a musique"], stems: ["dj", "sonorisation", "animateur", "maitre de ceremonie"] },
  { words: ["chaises", "chaise", "baches", "bache", "tentes", "tente", "chapiteau", "location de chaises", "materiel de fete", "vaisselle", "tables", "location materiel", "location de materiel"], stems: ["chaises", "location de materiel", "loueur"] },
  { words: ["salle de reception", "salle des fetes", "salle", "espace", "salle de conference", "salle de mariage", "espace evenementiel"], stems: ["salle de reception", "espace evenementiel"] },
  { words: ["decoration de fetes", "decorateur floral", "bouquet", "fleurs", "fleuriste", "arche", "ballons", "decoration evenementielle"], stems: ["decorateur", "floral", "decoration"] },
  { words: ["pompes funebres", "funerailles", "deuil", "cercueil", "corbillard", "enterrement", "morgue", "obseques"], stems: ["pompes funebres"] },

  // Commerce & boutiques
  { words: ["boutique", "magasin", "commerce", "vente", "vendeur", "vendeuse", "achat", "shop", "store", "depot"], stems: ["boutique", "magasin", "vente", "commerce"] },
  { words: ["alimentation", "alimentation generale", "epicerie", "epicier", "superette", "supermarche", "provisions", "vivres", "courses", "denrees", "marche"], stems: ["alimentation", "epicerie", "superette", "supermarche"] },
  { words: ["boucherie", "boucher", "viande", "boeuf", "mouton", "porc", "charcuterie"], stems: ["boucher"] },
  { words: ["poissonnerie", "poissonnier", "poisson", "poissons", "crevettes", "fruits de mer"], stems: ["poissonn", "pisci"] },
  { words: ["fruits", "legumes", "fruits et legumes", "marche", "tomates", "oignons", "vendeuse de legumes", "maraicher", "maraichage"], stems: ["fruits et legumes", "maraicher"] },
  { words: ["surgeles", "produits surgeles", "congeles", "poulet congele", "viande congelee"], stems: ["surgele"] },
  { words: ["gaz", "gaz domestique", "bouteille de gaz", "recharge gaz", "butane", "depot de gaz"], stems: ["gaz"] },
  { words: ["quincaillerie", "quincaillier", "outil", "outils", "visserie", "clous", "ciment", "materiaux", "materiaux de construction", "fer a beton", "sable", "gravier", "tole", "peinture", "colle"], stems: ["quincaillerie", "materiaux", "peinture"] },
  { words: ["meubles", "magasin de meubles", "ameublement", "salon", "canape", "matelas", "literie", "mobilier"], stems: ["meuble"] },
  { words: ["librairie", "livre", "livres", "manuel", "manuels", "papeterie", "fournitures", "fournitures scolaires", "cahier", "cahiers", "stylo", "stylos", "papier", "rentree scolaire"], stems: ["librairie", "papeterie", "fournitures"] },
  { words: ["jouet", "jouets", "jeux pour enfants", "cadeau", "cadeaux", "poupee", "peluche"], stems: ["jouet"] },
  { words: ["carte sim", "sim", "puce", "mtn", "moov", "celtiis", "credit", "recharge", "unites", "forfait", "internet mobile", "data mobile", "telecom", "telecoms", "telecommunications"], stems: ["sim", "telecom", "telephon"] },
  { words: ["mobile money", "momo", "transfert d'argent", "transfert", "envoi d'argent", "retrait", "depot d'argent", "agent momo", "western union", "moneygram", "paiement", "paiement electronique", "flooz", "celtis cash"], stems: ["mobile money", "transfert", "paiement"] },
  { words: ["change", "bureau de change", "devise", "devises", "euro", "dollar", "cfa", "bureau de change"], stems: ["change"] },
  { words: ["banque", "bancaire", "compte bancaire", "credit", "pret", "epargne", "microfinance", "mutuelle", "tontine", "caisse", "financement", "finance", "emprunt", "agence bancaire", "guichet"], stems: ["banque", "microfinance", "finance"] },
  { words: ["assurance", "assureur", "assurances", "assurance auto", "assurance sante", "sinistre", "police d'assurance", "courtier"], stems: ["assurance"] },
  { words: ["produits chinois", "chinois", "importation", "import-export", "articles divers", "bazar", "quincaillerie generale", "cadeaux"], stems: ["chinois"] },
  { words: ["tissus", "tissu", "pagnes", "pagne", "wax", "bazin", "dentelle", "textile", "coupon", "cotonnade"], stems: ["tissus", "pagne"] },
  { words: ["meches", "meche", "perruques", "perruque", "extensions", "tissage cheveux", "cheveux", "produits capillaires", "soins capillaires", "capillaire"], stems: ["meche", "capillaire", "coiff"] },
  { words: ["materiel informatique", "ordinateurs", "vente d'ordinateurs", "pieces electroniques", "composants", "composant", "cartes electroniques", "resistances"], stems: ["materiel informatique", "pieces electroniques"] },
  { words: ["decoration interieure", "deco", "rideaux", "tapis", "luminaire", "luminaires", "cadres", "vases"], stems: ["decoration"] },
  { words: ["parapharmacie", "produits de beaute", "hygiene", "complements alimentaires", "bien-etre"], stems: ["parapharmacie"] },

  // Éducation & formation
  { words: ["ecole", "ecoles", "education", "enseignement", "scolarite", "inscription scolaire", "primaire", "maternelle", "college", "lycee", "universite", "faculte", "etablissement scolaire", "institut", "superieur"], stems: ["ecole", "college", "lycee", "universite", "enseignement", "creche", "garderie"] },
  { words: ["creche", "garderie", "maternelle", "jardin d'enfants", "garde d'enfants", "baby-sitter", "baby sitter", "nounou", "garde d'enfant", "bebe"], stems: ["creche", "garderie", "garde d'enfants", "maternelle"] },
  { words: ["professeur", "enseignant", "instituteur", "institutrice", "maitre", "maitresse", "repetiteur", "repetition", "cours particuliers", "cours de soutien", "soutien scolaire", "cours a domicile", "tuteur", "tutorat", "repetiteur"], stems: ["professeur", "instituteur", "repetiteur", "soutien"] },
  { words: ["formation", "formateur", "centre de formation", "apprentissage", "apprendre", "stage", "atelier de formation", "certification", "formation professionnelle"], stems: ["formation", "formateur"] },
  { words: ["langues", "langue", "anglais", "allemand", "espagnol", "francais", "chinois", "cours de langue", "ielts", "toefl", "centre de langues"], stems: ["langues"] },
  { words: ["bibliotheque", "lecture", "salle de lecture", "livres", "documentation"], stems: ["bibliotheque"] },

  // Administration, droit, finance
  { words: ["avocat", "avocats", "cabinet d'avocats", "juridique", "juriste", "droit", "justice", "tribunal", "conseil juridique", "notaire", "huissier", "contentieux", "litige"], stems: ["avocat", "juridique", "juriste"] },
  { words: ["comptable", "comptabilite", "expert comptable", "expert-comptable", "impots", "fiscalite", "declaration", "bilan comptable", "audit", "gestion", "paie", "fiscal"], stems: ["comptable", "comptabilit"] },
  { words: ["secretaire", "secretariat", "assistant", "assistante", "administratif", "administration", "saisie", "courrier", "redaction de documents", "dactylographie"], stems: ["secretaire", "secretariat", "administratif"] },
  { words: ["ressources humaines", "rh", "recrutement", "recruteur", "emploi", "travail", "cv", "interim", "embauche", "placement", "chasseur de tetes"], stems: ["ressources humaines", "recrutement", "rh"] },
  { words: ["conseil", "consultant", "consultante", "conseiller", "cabinet de conseil", "etude", "etudes", "expertise", "business plan", "accompagnement"], stems: ["conseil"] },
  { words: ["immobilier", "immobiliere", "agent immobilier", "maison a louer", "maison a vendre", "terrain a vendre", "appartement", "parcelle", "location maison", "loyer", "courtier immobilier", "bail", "expert immobilier", "villa", "studio"], stems: ["immobilier"] },
  { words: ["securite", "securite privee", "gardien", "gardiennage", "vigile", "agent de securite", "surveillance", "garde", "veilleur", "sentinelle", "videosurveillance"], stems: ["securite", "gardien", "gardiennage"] },

  // Propreté, environnement, services
  { words: ["nettoyage", "nettoyeur", "menage", "femme de menage", "femme de ménage", "homme de menage", "entretien", "proprete", "lavage de tapis", "lavage de canapes", "nettoyage de bureaux", "vitres", "balayage", "balayeur", "desinfection", "agent d'entretien"], stems: ["nettoy", "menage", "entretien", "laveur", "proprete"] },
  { words: ["aide a domicile", "aide menagere", "auxiliaire de vie", "garde malade", "garde-malade", "dame de compagnie", "personnes agees", "aide-menagere", "employe de maison", "bonne", "domestique"], stems: ["aide a domicile", "auxiliaire de vie", "domicile"] },
  { words: ["dechets", "ordures", "poubelle", "poubelles", "collecte", "ramassage", "ramassage d'ordures", "salubrite", "assainissement", "vidange", "fosse septique", "fosses septiques", "vidangeur", "latrines", "egout", "curage"], stems: ["dechets", "assainissement", "vidangeur", "collecteur"] },
  { words: ["reservoir", "reservoirs", "citerne", "citernes", "nettoyage de reservoir", "eau potable", "chateau d'eau"], stems: ["reservoirs"] },
  { words: ["deratisation", "deratiseur", "rats", "souris", "rongeurs", "cafards", "cafard", "moustiques", "punaises", "termites", "insectes", "insecticide", "desinsectisation", "desinsectiseur", "fumigation", "fumigateur", "nuisibles", "traitement anti-termites", "cancrelats"], stems: ["deratis", "desinsect", "fumig"] },
  { words: ["linge", "plieur", "repassage", "lavage de linge", "lessive", "buanderie"], stems: ["plieur", "blanchisser", "pressing"] },
  { words: ["depannage", "depanneur", "maintenance", "reparation", "reparateur", "reparer", "panne", "dépannage", "bricoleur", "bricolage", "homme a tout faire", "petits travaux", "service a domicile", "technicien"], stems: ["depannage", "maintenance", "reparation", "technicien"] },
  { words: ["location de materiel", "loueur de materiel", "location d'outils", "echafaudage", "betonniere", "groupe electrogene", "generateur"], stems: ["location de materiel", "loueur"] },

  // Agriculture & élevage
  { words: ["agriculteur", "agriculture", "cultivateur", "champ", "champs", "ferme", "fermier", "exploitation agricole", "plantation", "cereales", "mais", "riz", "soja", "cereale", "producteur", "recolte", "semences"], stems: ["agricult", "producteur", "cerealier", "exploitant"] },
  { words: ["eleveur", "elevage", "betail", "vache", "vaches", "boeufs", "moutons", "chevres", "bovin", "bovins", "porc", "porcs", "porcin", "porcins", "cochon", "cochons"], stems: ["eleveur", "elevage"] },
  { words: ["aviculteur", "aviculture", "poulet", "poulets", "poules", "poule", "oeufs", "poulailler", "volaille", "pintade", "canard", "dinde", "poussins"], stems: ["aviculteur"] },
  { words: ["pisciculture", "pisciculteur", "poisson d'elevage", "aquaculture", "aquaculteur", "etang", "silure", "tilapia", "poissons"], stems: ["pisciculteur", "aquaculteur"] },
  { words: ["cuniculteur", "cuniculture", "lapin", "lapins", "clapier", "aulacode", "aulacodes"], stems: ["cuniculteur"] },
  { words: ["palmier", "huile de palme", "palmeraie", "huile rouge", "noix de palme", "sodabi", "palmier a huile"], stems: ["palmier"] },
  { words: ["arboriculteur", "arboriculture", "verger", "manguier", "manguiers", "orangers", "agrumes", "anacardier", "anacarde", "noix de cajou", "cajou", "ananas", "banane", "bananes", "papaye", "avocat fruit"], stems: ["arboriculteur"] },
  { words: ["tubercules", "racines", "igname", "manioc", "patate", "patates", "gari", "cossettes", "taro", "racines et tubercules"], stems: ["tubercule", "racines"] },
  { words: ["maraicher", "maraichage", "legumes", "tomate", "piment", "oignon", "gombo", "laitue", "carotte", "chou"], stems: ["maraicher"] }
];

const STOP = new Set(["de", "du", "des", "la", "le", "les", "en", "et", "a", "au", "aux", "un", "une", "d", "l"]);
const fold = (s) => String(s || "").toLowerCase().replace(/œ/g, "oe").normalize("NFD").replace(/[\u0300-\u036f]/g, "");

// Index : token -> ensembles de radicaux
const INDEX = new Map();
for (const g of GROUPS) {
  const tokens = new Set();
  for (const w of g.words) for (const t of fold(w).split(/[\s'’-]+/)) if (t && !STOP.has(t)) tokens.add(t);
  for (const t of tokens) {
    if (!INDEX.has(t)) INDEX.set(t, new Set());
    for (const st of g.stems) INDEX.get(t).add(fold(st));
  }
}

// Renvoie les radicaux équivalents pour un mot saisi par le client (déjà replié ou non).
function synonymStems(word) {
  const w = fold(word).replace(/[^a-z0-9+]/g, "");
  if (w.length < 2) return [];
  const out = new Set();
  const addFor = (t) => { const s = INDEX.get(t); if (s) for (const x of s) out.add(x); };
  addFor(w);
  // pluriel simple
  if (w.length > 3 && w.endsWith("s")) addFor(w.slice(0, -1));
  if (w.length > 4 && w.endsWith("x")) addFor(w.slice(0, -1));
  // saisie partielle (« coiff », « plomb ») : uniquement à partir de 4 lettres
  if (w.length >= 4) for (const [t, s] of INDEX) if (t.startsWith(w)) for (const x of s) out.add(x);
  // Les radicaux trop courts ratissent trop large dans une recherche LIKE
  return [...out].filter(x => x.length >= 4);
}

module.exports = { synonymStems, GROUPS };
