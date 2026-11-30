# Otomatik kod incelemesi (CodeRabbit)

Bu depoya CodeRabbit bagli oldugunda her pull request'te satir satir inceleme
yorumu gelir. Kurallar `.coderabbit.yaml` dosyasinda:

- Yorum dili Turkce, profil `chill`.
- `src/**` icin projeye ozel kurallar: SSRF/URL dogrulama, token sizintisi,
  bos cevap cache'i, testlerde gercek assert.
- `node_modules`, `package-lock.json`, `bin/`, `public/` inceleme disi.

Depo 10 yildizin altinda oldugu icin CodeRabbit PR'i kendiliginden
incelemiyor; `.github/workflows/coderabbit-autoreview.yml` PR acilinca
`@coderabbitai review` yorumunu bir kez atiyor.
