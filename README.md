# Dzwonek

Prywatny kanał dla dwóch osób w przeglądarce, jak jeden kanał Discorda: rozmowa głosowa, stream ekranu do 4K i 60 klatek
na sekundę z dźwiękiem, kamera, czat, pliki i dźwięki. Bez instalowania, kont i własnego serwera: wysyłasz znajomemu
link, on go otwiera, dzwonisz, on odbiera.

## Jak zacząć

1. Otwórz stronę Dzwonka, wpisz imię i kliknij **Wejdź**.
2. Kliknij **Kopiuj link** i wyślij go znajomemu, najlepiej w prywatnej wiadomości.
3. Znajomy otwiera link w przeglądarce, wpisuje imię i klika **Wejdź**. Od tej chwili możecie pisać na czacie.
4. Kliknij **Zadzwoń**. U niego zadzwoni i pojawi się **Odbierz**.
5. Przeglądarka zapyta o mikrofon. Trzeba się zgodzić.

Ten sam link działa wielokrotnie i prowadzi zawsze do tego samego kanału. Możecie go zapisać w zakładkach. Obie osoby
muszą mieć otwartą stronę, żeby było słychać dzwonek.

## Funkcje

### Rozmowa

- Dzwonienie, odbieranie, odrzucanie, anulowanie i rozłączanie. Gdy obie osoby zadzwonią naraz, rozmowa się zaczyna.
- Nieodebrane połączenie kończy się po 45 sekundach.
- **Głośność znajomego** od 0 do 200%, zapamiętywana.
- **Wyciszenie** mikrofonu (klawisz `M`) i **ogłuszenie** (klawisz `D`): nie słyszysz i nie jesteś słyszany.
- **Naciśnij i mów** z wybranym klawiszem. Działa tylko, gdy karta z Dzwonkiem jest aktywna.
- Zielona ramka pokazuje, kto mówi. Widać też czas rozmowy, opóźnienie oraz to, że znajomy jest wyciszony lub ogłuszony.
- Tłumienie szumów, usuwanie echa i automatyczna głośność mikrofonu, każde do wyłączenia.
- Wybór mikrofonu, głośnika i kamery, także w trakcie rozmowy, oraz sprawdzenie mikrofonu.
- Po chwilowej utracie sieci rozmowa próbuje się wznowić przez 30 sekund.

### Stream ekranu

- Udostępniający wybiera **15, 30 lub 60 klatek na sekundę** i największą rozdzielczość: 720p, 1080p, 1440p albo 4K.
  Może to zmienić także w trakcie streama.
- Wybiera też, co jest ważniejsze, gdy łącze lub komputer nie nadąża: **płynność** (domyślnie) albo **ostrość tekstu**.
- W trybie „płynność” aplikacja pilnuje klatek: gdy przez trzy sekundy wychodzi ich za mało, zmniejsza obraz o jeden
  stopień i o tym informuje. Większy obraz można potem wybrać ponownie.
- **Dźwięk streama** stereo, z **osobnym suwakiem głośności** od 0 do 200%.
- Pełny ekran (także dwuklikiem), małe okno nad innymi programami, prawdziwa rozdzielczość, klatki i przepływność.
- Streamować mogą obie osoby jednocześnie.

### Kamera, czat, pliki i dźwięki

- Kamera 720p (klawisz `V`).
- Czat działa też bez dzwonienia: odpowiedzi, edycja (strzałka w górę), usuwanie, reakcje, emoji, „pisze…”, linki
  oraz `**pogrubienie**`, `*kursywa*`, `~~skreślenie~~` i kod w odwrotnych apostrofach.
- Wiadomość wysłana do nieobecnej osoby ma dopisek „czeka na odbiorcę”. Dojdzie, gdy oboje będziecie mieć otwartą stronę.
- Historia (do 300 wiadomości) zostaje w Twojej przeglądarce, zaszyfrowana kluczem z linku.
- Przycisk **+** pyta, co chcesz wysłać: zdjęcie lub film, muzykę, dokument albo inny plik. Okno wyboru pokazuje wtedy
  tylko pasujące pliki. Pliki można też przeciągnąć na stronę albo wkleić.
- Wybrane pliki (do 10 naraz, każdy do 100 MB) czekają nad polem pisania. Można któryś usunąć i dopisać wiadomość.
- Zdjęcia, filmy i muzykę widać i słychać od razu na czacie, a zdjęcie można powiększyć. Resztę się pobiera.
- Pliki wysyła się tylko w trakcie rozmowy, bo idą bezpośrednio. Od otwarcia
  strony można odebrać łącznie 1 GB. Odebrane pliki trzeba pobrać przed zamknięciem karty.
- Osiem dźwięków (soundboard), które słyszą obie osoby.
- Awatar: na start losowa postać z własnej ekipy Dzwonka (Pieróg, Ogór, Gołąb, Skarpeta, Szop, Kaktus, Czajnik, Tost).
  W ustawieniach można wybrać inną albo wgrać własny obrazek. Do tego własne imię i kolor.

## Dźwięk streama: co zaznaczyć

- Windows, aktualny Chrome lub Edge: w oknie wyboru ekranu włącz przełącznik udostępniania dźwięku.
- Dźwięk całego komputera jest dostępny tylko w przeglądarkach, które umieją wyciąć z niego głos rozmówcy. W pozostałych
  można przekazać dźwięk karty, bo inaczej znajomy słyszałby sam siebie.

## Od czego zależy jakość streama

- Ekran udostępniającego musi mieć co najmniej 3840×2160, żeby obraz był w 4K.
- Potrzebny jest szybki upload. Największe wartości dla 60 klatek: 12 Mb/s (720p), 25 (1080p), 45 (1440p), 80 (4K).
  Do 30 klatek około połowy z tego. Przy wolniejszym łączu obraz jest po prostu mniej ostry.
- Aplikacja wybiera H.264, bo koduje go karta graficzna. Bez tego 60 klatek w wysokiej rozdzielczości zwykle się nie uda.
- Przez pierwsze kilkanaście do trzydziestu sekund przeglądarka sprawdza łącze, więc obraz zaczyna mniej ostro i się poprawia.

Pomiar z 29 grudnia 2026: prawdziwe przechwytywanie karty z animacją na całym ekranie, obie przeglądarki na jednym
komputerze (i7-7700K, GTX 1080). To trudniejsze niż zwykły pulpit, ale bez prawdziwego internetu po drodze.

| Wybrano | Wynik |
| --- | --- |
| 1080p, 60 kl./s | 57-61 kl./s przez cały czas, obraz 1440×810 po 18 s |
| 4K, 60 kl./s | na starcie około 20-40, od 9. sekundy 59-61 kl./s; obraz doszedł do 2560×1440 |

Pełne 3840×2160 z takim obrazem dawało na tym komputerze tylko 35-42 kl./s, dlatego aplikacja zeszła do 1440p. Na
początku streama pewniejszy jest wybór 1080p lub 1440p.

## Jak to działa

1. GitHub Pages tylko wydaje pliki strony.
2. Przeglądarki wymieniają krótkie wiadomości („dzwonię”, „odbieram”, dane połączenia, czat poza rozmową) przez trzy
   publiczne skrzynki MQTT: `broker.emqx.io`, `broker.hivemq.com`, `test.mosquitto.org`. Używane są wszystkie naraz,
   więc wystarczy, że działa jedna.
3. Głos, ekran, kamera, pliki i czat w rozmowie płyną bezpośrednio między przeglądarkami (WebRTC). Awaria skrzynek nie
   przerywa rozmowy.
4. Serwery STUN Google mówią przeglądarce, jaki ma adres w internecie. Nie widzą rozmowy.

## Bezpieczeństwo

Nic nie jest „w 100% bezpieczne” i Dzwonek też tego nie obiecuje. Zabezpieczenia:

- Głos, obraz, pliki i czat w rozmowie są szyfrowane od przeglądarki do przeglądarki (wbudowane w WebRTC).
- Link zawiera losowy klucz 256-bitowy po znaku `#`. Przeglądarka nie wysyła tej części do serwera strony.
- Wiadomości w skrzynkach są szyfrowane AES-256-GCM kluczem z linku. Skrzynki nie widzą imion, adresów IP ani treści.
- Kopie i odtworzone wiadomości są odrzucane.
- **Kod bezpieczeństwa** (6 cyfr) pozwala wykryć podsłuch pośrednika, który zdobył link. Przeczytajcie go sobie na głos.
  Ten sam kod po obu stronach oznacza, że łączycie się bezpośrednio ze sobą. Mikrofon jest podłączany dopiero po jego pokazaniu.
- Mikrofon włącza się dopiero po kliknięciu **Zadzwoń**, **Odbierz** lub sprawdzania mikrofonu.
- Strona nie ma zewnętrznych bibliotek, reklam ani statystyk. Content-Security-Policy blokuje obcy kod.

Czego to nie zabezpiecza:

- **Kto ma link, może wejść do wolnego kanału**, zadzwonić, pisać i odczytać wiadomości czatu nagrane ze skrzynek. Gdy
  link wycieknie, otwórz stronę bez części po `#`, a dostaniesz nowy kanał.
- Kto ma dostęp do Twojej przeglądarki i linku (np. w jej historii), odczyta historię czatu. Przycisk **Wyczyść** ją usuwa.
- Rozmówcy mogą poznać nawzajem swoje adresy IP, bo łączą się bezpośrednio.
- Trzeba ufać kontu GitHub, z którego pochodzi strona, oraz przeglądarkom i komputerom obu osób.
- Operator skrzynki widzi adres IP łączącego się, godziny i wielkość zaszyfrowanych wiadomości.
- Ktoś może zakłócić zestawianie rozmowy, ale nie może jej w ten sposób odczytać.

## Ograniczenia

- Kanał jest tylko dla dwóch osób i nie łączy się ze zwykłymi numerami telefonu.
- **W niektórych sieciach połączenie się nie uda**, np. w firmowych albo gdy obie osoby są za restrykcyjnym NAT-em.
  Pomaga inne Wi-Fi. Pełne rozwiązanie to serwer pośredniczący TURN, którego aplikacja nie ma.
- Publiczne skrzynki są darmowe i nikt nie gwarantuje ich działania.
- Telefony zwykle nie pozwalają udostępniać ekranu z przeglądarki. Mogą go oglądać.
- Sprawdzane w Chrome na Windows. Firefox, Safari i telefony nie były testowane.
- Po aktualizacji strony obie osoby muszą ją odświeżyć.

## Pliki

| Plik | Rola |
| --- | --- |
| `index.html`, `style.css` | wygląd strony |
| `app.js` | obecność, dzwonienie, rozmowa, stream, kamera, pliki, ustawienia |
| `chat.js` | czat i jego zaszyfrowana historia |
| `sounds.js` | dzwonek, sygnały i soundboard, tworzone w przeglądarce bez plików dźwiękowych |
| `settings.js` | ustawienia zapamiętywane w przeglądarce, lista awatarów i kolorów |
| `avatars/` | osiem postaci narysowanych dla Dzwonka |
| `fonts/` | czcionka Bricolage Grotesque i jej licencja (SIL OFL 1.1) |
| `crypto.js` | szyfrowanie wiadomości i kod bezpieczeństwa |
| `mqtt.js` | mały klient skrzynek wiadomości |
| `tests/test_call.py` | testy z dwiema prawdziwymi przeglądarkami Chrome |
| `requirements-dev.txt` | pakiety potrzebne tylko do testów |
| `.nojekyll` | każe GitHub Pages podać pliki bez przetwarzania |

Adresy skrzynek są w dwóch miejscach i muszą się zgadzać: `MAILBOXES` w `app.js` oraz `connect-src` w `index.html`.

## Dla programisty

Testy (potrzebny Python i Chrome; niczego nie wysyłają do internetu):

```powershell
& "$env:LOCALAPPDATA\Dzwonek\venv\Scripts\python.exe" -m pytest
```

Podgląd na własnym komputerze: `python -m http.server 8765 --bind 127.0.0.1`, potem `http://localhost:8765`.
