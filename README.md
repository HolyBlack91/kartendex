# Kartendex

Web-App zum Scannen und Verwalten von Pokémon-Sammelkarten.

- Scannt die Kartennummer (z. B. `025/165`) per Kamera mit Texterkennung im Gerät (Tesseract.js)
- Kartendaten und Preise (Cardmarket, TCGplayer) über die [TCGdex-API](https://tcgdex.dev)
- Sammlung mit Anzahl je Variante und Sprache, Gesamtwert, Backup als JSON

Die App liegt im Ordner `docs/` (wird von GitHub Pages ausgeliefert und später mit Capacitor als Android-App verpackt).

Lokal starten: `py -m http.server 5173 --directory docs` und http://localhost:5173 öffnen.

Pokémon und Pokémon-Kartennamen sind Marken ihrer jeweiligen Inhaber. Dieses Projekt ist inoffiziell.
