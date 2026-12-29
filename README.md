# Dzwonek

Rozmowa głosowa we dwoje w przeglądarce, z udostępnianiem ekranu do 4K. Bez instalowania, kont i własnego serwera:
wysyłasz znajomemu link, on go otwiera, dzwonisz, on odbiera i gadacie.

## Jak zadzwonić

1. Otwórz stronę Dzwonka, wpisz imię i kliknij **Wejdź**.
2. Kliknij **Kopiuj link** i wyślij go znajomemu, najlepiej w prywatnej wiadomości.
3. Znajomy otwiera link w przeglądarce, wpisuje imię i klika **Wejdź**.
4. Gdy pojawi się, że jest na miejscu, kliknij **Zadzwoń**. U niego zadzwoni i pojawi się **Odbierz**.
5. Przeglądarka zapyta o mikrofon. Trzeba się zgodzić.

Ten sam link działa wielokrotnie. Możecie go zapisać w zakładkach. Obie osoby muszą mieć otwartą stronę, żeby było
słychać dzwonek.

## Funkcje

- Dzwonienie, odbieranie, odrzucanie, anulowanie, wyciszanie i rozłączanie.
- Jeśli obie osoby zadzwonią naraz, rozmowa po prostu się zaczyna.
- Nieodebrane połączenie kończy się po 45 sekundach.
- Udostępnianie ekranu do 3840×2160 i 30 klatek na sekundę albo do 1920×1080. Mogą to robić obie osoby.
- W trakcie widać prawdziwą rozdzielczość, liczbę klatek i przepływność, a nie obietnicę.
- Przekazywany jest dźwięk udostępnianej karty. Dźwięk całego komputera jest wyłączony, bo zawierałby głos drugiej
  osoby i robił echo.
- Po chwilowej utracie sieci rozmowa próbuje się wznowić przez 30 sekund.
- Trzecia osoba z tym samym linkiem dostaje informację, że rozmowa jest zajęta.

### Kiedy obraz będzie naprawdę w 4K

- Ekran osoby udostępniającej musi mieć co najmniej 3840×2160. Z monitora Full HD nie da się zrobić 4K.
- Potrzebne jest szybkie wysyłanie danych (upload). Limit ustawiony w aplikacji to 40 Mb/s dla 4K i 10 Mb/s dla 1080p.
- Przy słabszym łączu lub komputerze aplikacja prosi przeglądarkę, by najpierw zmniejszała płynność, a nie ostrość.
- Telefony zwykle nie pozwalają udostępniać ekranu z przeglądarki. Mogą go oglądać.

## Jak to działa

1. GitHub Pages tylko wydaje pliki strony.
2. Przeglądarki wymieniają kilka krótkich wiadomości („dzwonię”, „odbieram”, dane połączenia) przez trzy publiczne
   skrzynki MQTT: `broker.emqx.io`, `broker.hivemq.com`, `test.mosquitto.org`. Używane są wszystkie naraz, więc
   wystarczy, że działa jedna.
3. Głos i ekran płyną potem bezpośrednio między przeglądarkami (WebRTC). Awaria skrzynek nie przerywa rozmowy.
4. Serwery STUN Google mówią przeglądarce, jaki ma adres w internecie. Nie widzą rozmowy.

## Bezpieczeństwo

Nic nie jest „w 100% bezpieczne” i Dzwonek też tego nie obiecuje. Zabezpieczenia:

- Głos i ekran są szyfrowane od przeglądarki do przeglądarki (DTLS-SRTP, wbudowane w WebRTC).
- Link zawiera losowy klucz 256-bitowy po znaku `#`. Przeglądarka nie wysyła tej części do serwera strony.
- Wiadomości w skrzynkach są szyfrowane AES-256-GCM kluczem z linku. Skrzynki nie widzą imion, adresów IP ani treści.
- Kopie i odtworzone wiadomości są odrzucane.
- **Kod bezpieczeństwa** (6 cyfr) pozwala wykryć podsłuch pośrednika, który zdobył link. Przeczytajcie go sobie na głos.
  Ten sam kod po obu stronach oznacza, że łączycie się bezpośrednio ze sobą.
- Mikrofon włącza się dopiero po kliknięciu **Zadzwoń** lub **Odbierz**, a po rozmowie jest wyłączany.
- Strona nie ma żadnych zewnętrznych bibliotek, reklam ani statystyk. Content-Security-Policy blokuje obcy kod.

Czego to nie zabezpiecza:

- Kto ma link, może wejść do wolnego pokoju i zadzwonić. Gdy link wycieknie, otwórz stronę bez części po `#`, a dostaniesz nowy.
- Rozmówcy mogą poznać nawzajem swoje adresy IP, bo łączą się bezpośrednio.
- Trzeba ufać kontu GitHub, z którego pochodzi strona, oraz przeglądarkom i komputerom obu osób.
- Operator skrzynki widzi adres IP łączącego się, godziny i wielkość zaszyfrowanych wiadomości.
- Ktoś może zakłócić zestawianie rozmowy, ale nie może jej w ten sposób odczytać.

## Ograniczenia

- Rozmowa jest tylko dla dwóch osób i nie łączy się ze zwykłymi numerami telefonu.
- **W niektórych sieciach połączenie się nie uda**, np. w firmowych albo gdy obie osoby są za restrykcyjnym NAT-em.
  Pomaga inne Wi-Fi. Pełne rozwiązanie to serwer pośredniczący TURN, którego aplikacja nie ma.
- Publiczne skrzynki są darmowe i nikt nie gwarantuje ich działania.

## Pliki

| Plik | Rola |
| --- | --- |
| `index.html`, `style.css` | wygląd strony |
| `app.js` | dzwonienie, rozmowa, ekran |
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
