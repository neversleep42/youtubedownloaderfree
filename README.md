# Convertisseur YouTube

Une application web locale pour prévisualiser et enregistrer une vidéo YouTube en MP4 ou sa piste audio en MP3. Le serveur lit les pages publiques de YouTube sans clé API et sans appel à YouTube Data ou à Innertube.

## Démarrage

**Prérequis** · Node.js 24 ou supérieur, FFmpeg et un accès réseau à YouTube et Google Video depuis le serveur.

Depuis le dossier du projet :

```sh
node server.ts
```

Ouvrez [l’application locale](http://127.0.0.1:4173/). Node.js exécute TypeScript directement. Le démarrage ne nécessite aucune installation npm.

| Variable | Rôle |
| --- | --- |
| `PORT` | Port d’écoute sur `127.0.0.1`, par défaut `4173`. |
| `FFMPEG_PATH` | Chemin vers FFmpeg si le binaire n’est pas dans le `PATH`. |
| `GITHUB_REPOSITORY` | Identifiant du dépôt au format `propriétaire/dépôt`. Active le badge **GitHub Star**. |

## Utilisation

1. Collez le lien d’une vidéo YouTube.
2. Choisissez **MP4** ou **MP3** et attendez la préparation du fichier.
3. Vérifiez le résultat dans le lecteur, puis cliquez sur **Télécharger**.

L’historique est enregistré dans le navigateur. Vous pouvez rechercher un fichier par nom et filtrer les résultats par format. L’aperçu affiche aussi les métadonnées publiques et jusqu’à trois vidéos liées. Sélectionner une vidéo liée remplit le champ YouTube.

## Structure du projet

| Fichier | Rôle |
| --- | --- |
| `index.html` | Interface, prévisualisation et historique local. |
| `server.ts` | Serveur HTTP, transferts, relances et conversion FFmpeg. |
| `scraper.ts` | Lecture des données du lecteur dans le HTML public. |
| `crawler.ts` | File de métadonnées, déduplication et cache mémoire. |
| `player.ts` | Préparation des URL des flux dans un processus Node.js séparé. |

Les erreurs temporaires déclenchent jusqu’à deux relances avec une nouvelle lecture de la page. Le crawler traite une page à la fois et garde ses résultats en mémoire pendant quinze minutes. Les fichiers de conversion restent temporaires sur le serveur et sont supprimés après la réponse.

## Vérification des types

```sh
npm install
npm run typecheck
```

## Avis d’utilisation

Chacun est libre d’utiliser ce logiciel et responsable de l’usage qu’il en fait. Téléchargez ou convertissez uniquement les contenus que vous êtes autorisé à utiliser, dans le respect des droits d’auteur et des conditions d’utilisation de YouTube. La disponibilité dépend des flux accessibles depuis le serveur.

Les scripts de traitement du lecteur fournis dans `vendor/ejs` proviennent de [yt-dlp/ejs 0.8.0](https://github.com/yt-dlp/ejs). Leur licence est incluse dans le dossier correspondant.
