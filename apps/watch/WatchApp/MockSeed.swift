#if DEBUG
import Foundation

/// DEBUG-only screenshot seed (Move+Stress --mock pattern).
/// Launch: --mock [--mock-screen=music|playlist|podcasts|show|
/// nowplaying|nowpaused|nowshuffle|nowrepeatall|nowrepeatone|nowpodcast|nowempty|nowvolume|nowvolumesheet|nowmuted|nowerror|nowpending|nowloaderror|settings|settings-artwork|settings-downloading|
/// settings-waiting|settings-error|settings-complete|settings-mid|settings-bottom]
/// In-memory only: never writes Prefs/Keychain/disk, never networks
/// (AppState skips refresh/telemetry when enabled), excluded from
/// Release builds entirely.
enum MockSeed {
    static var isEnabled: Bool {
        ProcessInfo.processInfo.arguments.contains("--mock")
    }
    static var screen: String {
        for arg in ProcessInfo.processInfo.arguments
        where arg.hasPrefix("--mock-screen=") {
            return String(arg.dropFirst("--mock-screen=".count))
        }
        return "music"
    }
    /// Programmatic tap proof: --mock-action=song|episode|same
    /// drives the same AppState entry points row taps call.
    static var action: String? {
        for arg in ProcessInfo.processInfo.arguments
        where arg.hasPrefix("--mock-action=") {
            return String(arg.dropFirst("--mock-action=".count))
        }
        return nil
    }

    static let tracks: [Track] = [
        ("t1", "Silver Morning Run", "Example Artist", 214.0),
        ("t2", "Firelight Over the Bay", "Example Artist", 187.0),
        ("t3", "Celadon Remix", "Example Artist", 243.0),
        ("t4", "Evening Run", "Example Artist", 201.0),
        ("t5", "A Very Long Playlist Title Indeed", "Example Artist", 176.0),
        ("t6", "Stage Overture", "Example Artist", 228.0),
        ("t7", "Hill Climb", "Example Artist", 195.0),
        ("t8", "Night Drive Home", "Example Artist", 232.0),
    ].map { id, title, artist, dur in
        Track(id: id, title: title, artist: artist,
              albumTitle: "Morning Mix", durationSec: dur,
              key: "tracks/\(id).mp3",
              artworkKey: id == "t1" ? nil : "art/\(id).jpg",
              sizeBytes: 6_000_000, sourceId: nil, sourceUrl: nil,
              publishedAt: nil)
    }

    /// 58-track / 386 MB library for the Settings download matrix
    /// (synthetic fixture). Sizes sum
    /// to exactly 386,000,000 bytes.
    static let settingsTracks: [Track] = (0..<58).map { i in
        let base = tracks[i % tracks.count]
        return Track(
            id: "t\(i + 1)",
            title: i < tracks.count ? base.title : "WaveC Track \(i + 1)",
            artist: base.artist, albumTitle: base.albumTitle,
            durationSec: base.durationSec, key: "tracks/t\(i + 1).mp3",
            artworkKey: nil,
            sizeBytes: 386_000_000 / 58 + (i == 0 ? 386_000_000 % 58 : 0),
            sourceId: nil, sourceUrl: nil, publishedAt: nil)
    }

    static let playlists: [LibraryPlaylist] = [
        LibraryPlaylist(id: "p1", title: "Morning Mix",
                        description: nil,
                        trackIds: tracks.map(\.id),
                        sourceUrl: nil, updatedAt: nil),
        LibraryPlaylist(id: "p2", title: "A Very Long Playlist Title Indeed",
                        description: nil, trackIds: ["t5", "t3", "t7"],
                        sourceUrl: nil, updatedAt: nil),
        LibraryPlaylist(id: "p3", title: "Evening Mix",
                        description: nil, trackIds: ["t4", "t6", "t1"],
                        sourceUrl: nil, updatedAt: nil),
        LibraryPlaylist(id: "p4", title: "Stage Mix",
                        description: nil, trackIds: ["t6", "t2", "t8"],
                        sourceUrl: nil, updatedAt: nil),
    ]


    /// Distinct generated covers per playlist for the Music-home
    /// screenshot matrix (DEBUG only). Keyed by playlist id; the
    /// cover-selection logic itself is exercised because p1's
    /// first track (t1) has no artworkKey and must be skipped.
    static let coverArtworkDataByPlaylist: [String: Data] = [
        "p1": Data(base64Encoded:
            "iVBORw0KGgoAAAANSUhEUgAAAPAAAADwCAIAAACxN37FAAAMAUlEQVR42u3dTXPb1hWH8cNTzHQs" +
            "u6Jn5M40ftlEsZ2sk3ZVLaiJJ3LW9qafs46lLEQt48Yv6bLxTOM0saXJlLLEROoSXVwSBEiQBEES" +
            "uPfg4cY0hrLg//nx8OICuGzFf/trHIt7DP8UiUfPC29s5b5y9OKiG1s5G+PsL01tTG/PbmwVfuWs" +
            "jSIt8gkoH6VaaLaUj1ItNFvKR6kWmi3lo1QLzZbyUaqFZkv5KNVCs6V8lGqh2VI+SrXQbCkfpVpo" +
            "tpSPUi00W8pHqRaaLeWjVAvNlvJRqoVmS/ko1UKzpXyUaqHZUj5KtdBsKR+lWmi2lI9SLTRbykep" +
            "Fpot5aNUC82W8lGqhWZL+SjVQrOlfJRqodlSPkq10GwpH6VaaLaUj1ItNFvKR6kWmi3lo1QLzZby" +
            "UaqFZkv5RFQLzbkb//hgN72rMiWfX74+9Cqf1uXjHTSjWURuPNhN/0wRzeOPWE6GvuvKp3X5eAfN" +
            "Tda89WB38mfKaU5vHMiuPJ/WxeMdNDdQ840Hu2MbV6g5I/vgsMp8WhePd9DcKM1JS65Ac/I4Pjis" +
            "Jp/WxaMdNDdE843Pd3OjWLfmJLTjg+6682n99mgHzeY13/h8d/ynKtccjwYh3fXlo2hGc5WaReRP" +
            "X3TWl8+gQ6PZpGZH2SvNksonGYGsMB9FM5pr0SwiH3zRWXk+imY016J5bPixqnxavz7aQbMlzVtD" +
            "yv5rTj9/t99dST6KZjTXrllEbu51VpKPohnNtWt2jw/2Osvno2hGsw+a3X9w2KfL56NoRrMnmod9" +
            "eneZfBTNds78h695+XwUzczQ+ab55l6ndD6KZjR7pdn95VYy6bGCaTs0o7lWzemJvEXzUTQzbvZQ" +
            "c+l8FM2BavbtGrp1aL5VeDCd5KNoRrOfmt3j9sPOQvkomhlpeKu5RD6K5uA0134nVcWaR026QD6K" +
            "5sB6c0xvnpWPojkszbXcs1275tvpKbyZ+Sia6c02erPbQ0Uzq8MEodmNpOf6UTTTm/3XLIXzUTSj" +
            "2YzmzLQdmpu5qmJAmnMODSeoKJrpzTZ6s4yPodGM5sA1D+4pRHNDViM3oPmOm+uYTkXRTG+20Ztn" +
            "TNuhGc2+apY5fhTNQZ4rbapmmZePohnNZjSPTduh2VPNBb9hrSGa73zZKTJth2Z6c9i9OT1th2Y0" +
            "W9DsxtBoRrMRzbLI1XZoRrPvmkVaimbx/lwpmov7UTSHfq4Uzel8FM1oDkuzzMxH0YxmM5pnX22H" +
            "ZjQHpnnG1XZoRnN4mstM26EZzd5qlsI3yaIZzQFoloWm7dBcVz6/fH2I5mTjj18dzfCjaKY3B9Wb" +
            "ZbYfRTOazWguNG2HZq/zQXP2f61oRrMZzXOm7dDsj+aT1HFhkzX/+ORoNhVFM705mN4s8/NRNKM5" +
            "FM1SIB9FcyiaT8Zmo5un+c2To7l+FM30Zhu9OWfaDs2ez/mgea4fRXNA50pPDg4bq/lNMr9RZNoO" +
            "zaHNx9Obp0/boTkgzceuSTdM8w/ucLBAPorm0M+V0psz03ZoDk7z8UG3UZrfPDkqno+imd5soze7" +
            "fBTNIWo+cU26AZrf/P1ooXwUzYGeKz3e76J5Mh9Fc4iaGWlMy0fRHK7m5OjQpOYfhlduLJSPojno" +
            "3nx80EVzdtoOzYGPNNxgGs1utxXNYY+bY8bNmd1WNBvQ/G6/a0ZzgYueZ+WjaLZxrvTdfhfNxaft" +
            "0BxAPu+edhuuueC0HZqDyefdfrfJmkUkQrOxc6VuPH1zr9OEOY3JfBTNljQnG98+7TZQ8+xpOzSH" +
            "/dn1dr/bNM0iEqHZ8LnSt/tdEbm11/FNc4mrjgrmo2g2f67054nhh1XNsevQaDZ/dunnp91Y5PbD" +
            "Tr2aF7r3pFw+EZqlMedKB6xTI5DKNBe/y3XJfCI0N+1cqRuBuG5dgeaC62msKp8IzY3SnDz/aTCw" +
            "biUNu/p16NaRT4TmBmpO5+NkxyJ3HnaW1zx3/eZ15xOhmXOl7s+fnnbTe3jny04RzbO/k6r6fCI0" +
            "ozk3iv981Q0xH0Uzmi3lo1QLzZbyUaqFZkv5KNVCs6V8lGqh2VI+SrXQbCkfpVpotpSPUi00W8pH" +
            "qRaaLeWjVAvNlvJRqoVmS/ko1UKzpXyUaqHZUj5KtdBsKR+lWmi2lI9SLTRbykepFpot5aNUC82W" +
            "8omCq9az9z0pUK2/XN9CcwPf7ZH/1Xr2vlf8DvvkyT9G7luxyJ+vb6G5CZ9dkbfV+ua0N7GxqObU" +
            "s0G1vj3ruVcOZKPZ6GdX5Fu1nr0/FZESa/nM0Jx+5bdng/fJZ5kxCZqNfHZF/uyNo7xWzenH87Ne" +
            "LPJZewvNlkZikQ97882QcmWak9c+P++JyKftLTTbGIlF9e7Ns/enmd9Vrebk+fPznsRD1mgOeSSm" +
            "aE5e6bo1moM+rohq2ZvBkZ9PmiUzArmB5kCPKxTNE69svTjroTnQo2RF85hmt/FFeviB5nBGYlFl" +
            "e/Ps9DQHlpea3ePFeS8W+XRzC80BHVcomnM1J/8XxxrNoRwlK5plXrUmhx9o9nYkpmguUq1Bn0az" +
            "98cViuYi1RKRl+c9NPt/lKzV7k2omif/WTT7eVyhzNAV1/yi30Oz53M+iuaFevPLfg/NPs/5KJoX" +
            "HWmkBtNo9m4kpoybGTeb0Zy569vqNXTr0Pyyf4pmP9/tiuZFNYu0RORVv4dmDz+7lJFGCc30Zm9H" +
            "YmrjTqpaNL/q99Ds23GF0pvpzZbuZtBV7U3F92x7onnUpNHsx7td6c30ZjOa3Rg6gNVhfNb8qt9D" +
            "sz/vdqU3L9Wbhd7s12eXrmtv0IzmOkZiuvzerHZVxeA0i8h3v/bQ7MlxhdKbl9RMb/bqKFnRjGZL" +
            "dwHrkntTbjVye5pHow4013pcofRmerMZzWWm7dCMZp/PLima0WxphQZFM5otrTeiy+xNwW9Ya4Zm" +
            "+a7/XzTX/m7XZfYGzZO/AM31fnZpBXuDZjRXlo+iGc1mNM+ZtkMzmoO7/lvRjGZL640omtFsafUc" +
            "RTOazWjOmbZDM5qDvm9S0YxmS+v0KZrRbEaziET/PD8b+1fmcExt/PflbyU0TyVYTLOU1jzzfVVc" +
            "s0wvzO/1d/nVkvn5xHk/M0vzlN2eG1rxWyRlEc1F3+25v2iKZimoeWKhmTKay/Vmw5oLlBDN69Xs" +
            "QJfX/Mm1NpqTJx9daaO5Xs0yfuqb3ly6Nwu9uX7Ng3U5SmuO0Vzo30dzRZonpu3QjOaQNWen7dCM" +
            "5sA1y+irkUtpHhwXolnkwyttNNeueQi6rGZ6M73ZK83iLk5aSrOgGc2+aB479V1S8yd/aDdc83Zm" +
            "vIHm2jQPZjnozfRmG5pTB4VoLq05RrMvmuMM6LKaY5GPJ0YdzdG8vdFGsyea86ftFtU8dRfpzWiu" +
            "VnPOtF05zbHI/WvtBmre3mij2R/N49N2pTXTm9Hsg2aZd7XdYponm7Rtzdsb19HslebRtN3ymoXe" +
            "jOa6NYtMvdqulOZY7l9tN0TzhxttNPumWaZcbVdSs9v48cg0mtFcqeY4b9puKc2MNNBco+bJabsV" +
            "aI5F7l+9bljz4EwKmv3TPDZttxrNbm/upQbTaEZzNZrTV9utUrPb6A4Q0YzmyjRLsi7HyjUzbkZz" +
            "9Zod6DVqnpjFC1jz9kYbzZ5rlrHLR1fcm93A41obzWiuRnPm8tF1aJ5mGs1oXodmyVsfesWa3ePe" +
            "tTaa0bxuzSISVaDZ7aKbyPvXxTlzGmhek2YZu0l2fZqT5/dy5vLQjObVaM7cJFuBZve4e7WNZjSv" +
            "Q/NgyFGl5vTw4/uLvm+aueooaM2SuXy0Ks2jI8Wrm2hG8wo1xyJRXZqHw49NieX7y369mrn3xIbm" +
            "4ZCjJs3Jxnsbm7HI68t+9Zq5y9WSZhGJatec/Hk3xboCzaynYU9zashRt+Zk490rm+6vr//XX4dm" +
            "1qEzrFni4SyHJ5ozw+srm25DzlCE9ZvRPCWKyE/NmXnrjc10tV4PzzXO1sx3UjVQcxa0l5pl4rtK" +
            "P9poz+/NfF9gIzXH076SwlvNhUYaaG6qZsn9Sgo0ozlQzTL5lRRoRnO4miXvajs0ozlUzZNX26EZ" +
            "zQFrluwdK2hGc9iaJXW1HZrRHLzmZKEZNKPZgmYR+T+0eOJ3/7XkyAAAAABJRU5ErkJggg==")!,
        "p2": Data(base64Encoded:
            "iVBORw0KGgoAAAANSUhEUgAAAPAAAADwCAIAAACxN37FAAAMfElEQVR42u3dS3MbxxHA8WYbQphb" +
            "KEsCdUisS6hHqqwcbNL6FMTHdHwhWJVvEFkSH5KOkQ9SZJGMJBI+WkQxh8lhgcUusQAWwD5mev+q" +
            "UhUIcMllz4/NxmzP7NqDfzrnnET/3PC/uPHH48ejz0o9doln3cKHyOS3Hj+3wCGZZ+7cwodknbkQ" +
            "n4Dio4wWmi3FRxktNFuKjzJaaLYUH2W00GwpPspoodlSfJTRQrOl+CijhWZL8VFGC82W4qOMFpot" +
            "xUcZLTRbio8yWmi2FB9ltNBsKT7KaKHZUnyU0UKzpfgoo4VmS/FRRgvNluKjjBaaLcVHGS00W4qP" +
            "MlpothQfZbTQbCk+ymih2VJ8lNFCs6X4KKOFZkvxUUYLzZbio4wWmu3Ex4kyWmg2o9kt2uDPaBEf" +
            "nzXLQg3+jBbx8Vyz5G/wZ7SIj/+axbkWo4XmzEN2/76R+sEnfwgnIrL/uu+PZhFZ2/rpEs1ozhCc" +
            "Q3PypeiQ/Ve/1ag5CRrNDdW8+3hj0u1ymlOZ+1W/es3ihqDR3DjNu4//JJICWaDm5Af7L/uVaRZx" +
            "a1s/fUFzozTvPt645q48zfG33n/Zr0CziKxt/eMLmhuieffbjUl3FWiOn+0d90vVnACNZtOadx9v" +
            "ZHGsVHP8ZO/4oiTNGQ3+aEZzqZpFpPvd7ZI0i7i1rR9/R7NVzcN3fj5pTn7p3vFFsZol2eCPZjRX" +
            "qXmYqgvVPG7wRzOaK9Y8NP39nQI1i8ja1o+/o9mS5t1vNzIO8VJz8pDe0fnqmtOLZNGM5po0i0j3" +
            "uzura5aMG2+iGc2Va44ej8qP5TXL9RtvohnNNWke5untO6toltSNN9GM5lo1j94mdpbWnLjxJpqN" +
            "XV0KU/MquTlx4000M0Pnk+budmfp+Cia0exhbu5ud5aLj6IZzX5WGt3tzhLxUTRTN/tYN8uS8VE0" +
            "B6rZtx66MjR3dzqLxkfRjGafc3N3p7NQfBTNVBoeVxqyaHwUzcFprn0lVcWauzub+eOjaCY328jN" +
            "uRr80exbfGpZs1275u7OZs74KJrJzb7nZlkgPormgDRXtjuMh5pHSXqOH0UzudlGbp7a4I9mNAeq" +
            "OaPBH83eai5pV8WANO/GVUfOBn80ez/n0+TcLHlCqmhGsxnNyWk7NHutuZDdyIPXLNJ9sjk7pIrm" +
            "gK+VNkxzrgZ/NKPZjOZEDY1mNIevOTlth2Y0B69ZUjfeRHPgd1hriObuk7szMCiayc0h5WaZg0HR" +
            "jObQNMsMDIpmNJvRLIl9OdCM5uA1iyze4I/muuOD5lnxUTSj2YzmxRr80YxmzzVL/gZ/NKPZf815" +
            "G/zRjOYgNEueBn80+xUfNMus+Cia0WxG85wGfzSjOSzNMqPBH83+aN5/3Udz/Gzv5//O8KNoDvZa" +
            "Kbk549MUzWgOSLPMi4+iGc1BaZbZ8VE0o9mMZkk2+KPZZ837r35Ds4jsPT2bHVJFM7nZRm4eN/ij" +
            "ObCrS2ieHh9Fcyia91/1G6557+fTnA3+aCY3B5+bEzU0moO9utQgzZIrPormgDTvv+w3VnPG/EYW" +
            "BkUzudlGbo5eVzSHpXn/Zb+BmveenuWMj6KZ3GwjNw/XFKI5LM3OSe+43yjNe09P88dH0WznWqnN" +
            "3CwLxUfRHKLm3vFFQzTv/et0ofgomgPNzb2jczRPxkfRTKVhoNKIv4uiOVzNw8LDqOa9p6dLxEfR" +
            "HPS10mHhgeZ8Df5oDuC3vXd4jub40xTNQWumbs7Z4I/mkDT3js7NaN57erpKfBTNNnJz7+gzmiWr" +
            "wR/NoVYavcPzhmuebPBHc9hzPr3Dz03WLCItNJu6Vupk7/CziHS3O02Y05g8RNFsSXN8TO/gUwM1" +
            "xw3+aDalOTqkd/i5aZpFXAvNJjUPpz4OPolId6djoOsob4M/mq1qHm+o/OJzQzSLSAvNtjVHj3sH" +
            "n8RJd2czoLUny8WnhWbzmseTegcfRSLWVWvOv8p1xfi00NwQzfHj3otPIm7EunTNOffTKCo+LTQ3" +
            "SnN8eO/FcF5vNyG74n3oyohPC80N1JyMT+/Fx+jp7pPN1TXP3b+57Pi00Nxkzak3js8/Jg/pPrmb" +
            "R/Pse1JVH58WmtGcXWo/+xhin4+iGc1G4pPelwPNaLawdknRjGYzmiV/gz+a0RzEDK+iGc1mNEt6" +
            "B380ozlszTK3wR/NaA7rWrKiGc2W1pUqmtFsaV2pohnNZjQnamg0o9nE2iVFM5otrStVNKPZ0rpS" +
            "RTOazWge33gTzWg2oHmUodGMZhOa0zU0mtEc/moPRTOazWiO9+UISfPlu+cTh8jkWrc/3vsBzQ3c" +
            "zb7lv+YswXM0i8jlf54nvpCs39tBcxP2MWx5q/nL22ciaam5NafPXERk8P4gerB+bxvNhncXavmm" +
            "OcrHbnKz7hU0Jw8fvD+IHq1/s41me2v+W/6czai0KFFz8stGste/2UGzpXWlLR/O5vLt84zRKlNz" +
            "/NHg/YshazSbWLvUqvdsLt89yx6tSjTHhwx+PRCR9b9sozn0/nhFc/xv8OEQzaH3x7dqOZvLd88m" +
            "QNasOXp98GGYqtEcombJ3+DfBM3x51/+eojmEDXnbfBvlObo9cGHAzSH2OfTquxsLuMLJd5rjg4Z" +
            "fDgUkfU/f4/mgDojFM2zRkvc4OQQzaFontPgj+bh7MfJIZpD6cFUNM/WPJz9ODlCcxAdxYrmuZpH" +
            "s9RHaPZcs2Q2+Bd9NhY0k5tDWe2hzNDl1zw4OUKzz5pltBUYmvPm5uGkB5p9XYmnaF600hi+QUSz" +
            "f5qT03bUzfnqZiE3e71KWgs/G9966ErQLIOTYzT7ueZf0byo5ujowekxmn3TnKihSz0bc5rJzX5q" +
            "lus33gx2JVUtmkdJGs2+aJbUjTfJzeTm8PfK0qLOpuI1215oFhmcHaHZq53flNy8tGZys2+ahxna" +
            "/91hfNY8OD1Gsz+VmJKbyc1mNIss3uCPZjR7q9m5BRv8K9hVMUTNg7NjNHsy56Pk5iJys6DZkxlM" +
            "RTOazWjO2+Bf+G7k9jQPzl6i2Yf3FUpuJjdbum+OlnY2DdMsaPZizkfRjGYzmmVGgz+a0RycZpnW" +
            "4F/sHdYaonlwdozm2ufjldxciGYhN3ugOaPBH81oDlezXGvwRzOag9YsyQZ/NKM5dM3jBn80o9mA" +
            "5uS0HZrRHLzmdA294tmgGc0ezMcrmovTLGiu/eqSohnNZjQnSw40r6xZ0Fx/JdYanLye9cPMzD3/" +
            "67/NoTnjqyyiedrh+TRPedc6R7PM1Zz9A6591Z7yqysZozXnF0Bk5u9hluaZP+A0zYuFdOoes9P9" +
            "TJ9FyBob55aYeLh2482lNE/5RWmu5ul/iNBckeaol2N5zX/Y/Bua46faX2+huV7NUQ1Nbi4iNzty" +
            "c/2aJXuRLJrRHKZmJ5OLZNGM5mA1y/VFsmhGc8iao5Jjec1OpH33EZpT7wjRXJ/mxLTdUppz+WhC" +
            "bhZysxeaE28K0Yzm8DWnQS+reVh1NFhz++stNPugOWpOWjk3O3Izmr3QLNMb/NGcW7Og2RfNMqXB" +
            "f2HN7c2HjdXcvrmFZk80S1aD/1K52ZGb0Vy/5skG/+U1tzuPGqg5Ss9o9kSzpBv8V8vNQm5Gc82a" +
            "k9N2BWhubz5qlOb2zS00e6U5vlJIbiY3W9A82qyxKM3OtTsPG6L5xsYWmn3TnK6hV9Y8/EN85yGa" +
            "0VyLZsm48eZqmuddXbGgWag0fNU8Al205nbnkWHNN27+Fc1+apbUmsJCc3O78wjNaK5Yc3LarvBK" +
            "Y/QGEc1orkrzuMG/cM3UzWiuXvMwQ5enuX3ngRnNN25uodlzzSJOS8zNzo1m8dCM5io0y3iRbDma" +
            "h3n69gM0o7kCzS59F6xSNI/y9AM0o7lszSLSqkBz9HpUT1+d/5s5DTSXpFnSW4GVqDnxNvEhmtFc" +
            "kubRItmqNE/MT6MZzUVqTpcclWgelR8PRdzV+Ru6jtBcoGbJbvAvWXP87W6kZj/QjOZVNYtIqy7N" +
            "Lp7Rc+7q4pd6NbP2xIZmEdeqUfN4Uu/2fXFy1X9TvWZWuVrSPFFD16E5frV964GIXF28YT8NNC+n" +
            "OS456tc8dnb7fvTk1cWbMjSzD51hzeLiGtoPzak9IGPZ/V/YvxnNeTRHGdpHzSnZt1I5NV1qT9XM" +
            "PakaqDlZcniq+dq9SkVc+9b9rChPHI7m5mmeduNNfzVPyc1oRnNyB380o9mEZhGnaEazGc2S1W2H" +
            "ZjSHqlmuN/ijGc0ha5b0drpoRnPYmqPNGtGMZiOaxzU0mtFsQLOI/B9QrHLPpwM0owAAAABJRU5E" +
            "rkJggg==")!,
        "p3": Data(base64Encoded:
            "iVBORw0KGgoAAAANSUhEUgAAAPAAAADwCAIAAACxN37FAAAMVklEQVR42u3dT3PbxhnH8Z92aIYt" +
            "da5jxe0hdlz3IInJC4hfgvgik+nR1L1/ZPnS1pmpZSupk9huTkmvjiOJoxy2B4AgQIAQQBLE7uLL" +
            "GY9gSpSgZz969GjxYHfH/uOhtVbRY/Y2OrBFT8aHRU9Gz9p6L9HiS9IfanPnkDq2RU/OX5L9POUv" +
            "uembJT7exMcwWmgOKT6G0UJzSPExjBaaQ4qPYbTQHFJ8DKOF5pDiYxgtNIcUH8NooTmk+BhGC80h" +
            "xccwWmgOKT6G0UJzSPExjBaaQ4qPYbTQHFJ8DKOF5pDiYxgtNIcUH8NooTmk+BhGC80hxccwWmgO" +
            "KT6G0UJzSPExjBaaQ4qPYbTQHFJ8DKOF5pDiYxgtNIcUH8NooTmk+BhGC80hxccwWmgOJz42uWOF" +
            "0UKz/5olaxgtNAejWTUb/Bkt4uO0ZtVp8Ge0iI/rmmXVY7TQXPiSwZ+OMie8JD5X3xy7o1nSzq9/" +
            "e4BmNBcIrqA5915dfn3couYMaDR3U/Pg4ZGWn2QtzemDtOytabZ2BhrNXdP8QeK4Ac3px8X58dY0" +
            "xxkazZ3SPHh4ZJdx3LTm5CWX58db0Cxp5/qvD9DcEc2DPx4VqGte87zCPp80qjkFGs1Bax48PMq8" +
            "pA3N8yLk5aQhzYUN/mhGc4OarfTb/XFDmiXtXP/lAZpD1RzPYLikOf3M5cvJZjUr2+CPZjRvT7Oi" +
            "VL1RzekGfzSjeauaY9MH4w1qnpUcaA5IczSV4YXm9JMXLybra85uSYFmNLekWdJwVn6so1nKN/ij" +
            "Gc1b1xwdDw/Ga2qebUmBZjS3rTkuqQ/H62hW4bocaEZzK5qjw+HBeGXNyq/LgeZA5nz81LxObl6Y" +
            "tkMzM3SuaB4ejleOj0Ezmh3MzcPD8WrxMWhGs5uVRvwHYs34GDRTN7tYN2vF+Bg0e6rZtR66JjQP" +
            "R+O68TFoRrPLuXk4GteKj0EzlUYAlUZ22g7N3EnlsObhaFw9PgbN5GbHc7PqxMeg2S/Nrdyz3brm" +
            "3dG4YnwMmsnNrudm1YiPQbNHmre2OoyDmudJutSPQTO5OYzcbNM1NJrRHIDm2ZYUaO7wqooeaR6O" +
            "jm4MqUGzv9dKyc0qbfBHM5r91lwwbYfmgFcj916ztPvZuDykBs3kZl80V4mPQTOag9GsggZ/NKPZ" +
            "W8026bZDM5oD0KxMgz+aPd9hrSOadz8dl2AwaCY3h5GbF6bt0Oz8fDyaK2AwaEazZ5pVhsGgGc3B" +
            "aJYqN/ij2dH4oDkbH4NmNAejWVUa/NGMZqc0qzQ+Bs1oDkbzDQ3+aEazX5pV0uCPZjQ7qrl0zseg" +
            "Gc3BaC5u8Eczmj3VrHyDP5od1Hz1zTGak8f7ryYlfgya/bpWSm4uj49BM5q90qxyPwbNaA5GszJ7" +
            "faMZzZ5r1nyvbzS7PR9/+fUxmq30/tnj8pAaNMvHa6Xk5iXxMWhGczCaC6bt0Oys5rjq6LDm9189" +
            "vjGkBs3k5jByc1xDo9kbzbbbmlUpPgbNHmm+OD/urOZkfqPcj0EzuTmM3Dxv8EezR5ovz487qDlK" +
            "z1XiY9BMbg4jN8ezHGj2TbO9PJ90SvP7Z4+rx8eg2ctrpeTmJfExaPZPs9XFy0lHNP/8r8e14mPQ" +
            "7Om10ssXEzTn42PQ7KNmKo1l8TFo9lfz5ctJwJrjKyk142PQ7PW10rjwQLNN7fWNZk81R4+Lswma" +
            "53t9o9lrzZa6ORsfg+YANF+8mASj+f2zx+vEx6A5jNx8MZvF67JmLWnwR7OXlcbF2aTjmgsb/NHs" +
            "8V/JF2eTLmuWtPPzn++hOQzN6U86PBx3YU4j/6UNmsPTLOni+aSDmq3Nb0mBZv81x/drJSV1ZzTH" +
            "JQeaw9OcfslwNA6g66hifAyaw9Ys6eLfk45oltRDc9ia4/Lj+URWw9G4Xc217j1ZLT49NAevOTn4" +
            "5flE0m7C2sm7XNeMz867L++huQuaF77Qbipbu7CexqbikwKN5s5oTn/F4eioCc1V1qFrIj4z0Gju" +
            "pOZ0fHY/G6+v+cb1m5uOz867L++hGc35l+x+Oq6iuXxPqu3HZ+fdFx+jGc2BxGd+xwqa0RzEvUsG" +
            "zWgO6b5Sg2Y0B6NZdRr80YxmD65XGDSjORjNyq3gj2Y0e6xZFRr80YxmbzTf2OCPZjT7pHk2D41m" +
            "NAehWcsb/NGMZv80F0/boRnNnmoumLZDM5r91bw4bYdmNHutOTNth2Y0+655vvEmmtEcgGZpYUsK" +
            "NKPZ87s9DJrRHIxmFTT4oxnNPncU97zTfPLqSvlHLvSPHvwGzR1czb7nvuaTb6/qLM0WHzz5NuP+" +
            "0ScDNAevWfOlwNzT/PdXl1r+3nLN+Y88+X4aPfnokwGaA14rq+ea5qiisLIb1JwO/ZPvpvOcjebg" +
            "VrDouXM2SXHcnOb0e0++m+YTNpq91hzV0O2fzcl/rpT/lE1qnpfa308lPbo/QHMY9y712j2bk1dX" +
            "2Q32tqo5eTx5PZXVo/sDNHut2Vpr0Jx8QMQazf5qjqfttn82cbnskubo4PT1VNLn9wdo9lGzlN/r" +
            "u8Oak8fp6ys0+6h5aYN/lzVH/zl9M0Wzj30+va2dzXwqw3nN0dsnb6aSPv94gGZfNCvf4I/mhdE6" +
            "fTNFsy+aFxv80Vw4WlH5gWb3NUvZGhrNy0YrytNodr+j2KD5Rs3R40lSe6DZ4f54s+2z8VPzsk2z" +
            "0eyU5riG7vgMXXXNp2+naHZZszJLgaG5Qm4+fTtFs7Oai6ft0FxeaZy+maLZTc0F03bUzTfWzUKz" +
            "q5oXp+2C7KFrQvPTt1M0O6hZC7tgoblSbpYk+/S/UzS7plnp5XSpNKprJje7qdkm3Xa+30nViuYo" +
            "SaPZqdWFDLmZ3BzSWlnG03u2HdEcV9JodkNzetqO3Exu9l5zMm3n+uowLmt++naKZnd+2g25mdwc" +
            "0hqzBs1oDkazknU51jmbza6q6J9m6ekPUzQ78tNuGjqb7mgmNzv1u8ugGc3BaL6hwb/K2ay2Gnl4" +
            "mp/+MEWzC39XGHIzuTmkfXMMmtEcjObiBn80o9lTzco3+KMZzf5q1kKDf92zqbjDWkc0n67SqITm" +
            "DcfHkJs3lJuFZhd+dxk0ozkYzcrs9b3a2aDZFp82mlv5u8KgGc3BaJbNb0nRxNmgGc3bio9BM5qD" +
            "0VwwbYdmNPurWfkGfzSvrFlobltzwS5YaEazv5qzJQea0ez/nWa9f85uWl5htF799KuWPOppVn3N" +
            "WuWnouwHYAXNuVcObu1U+Gm3qvtVKmq+MRS26LBcc+U/Elb5AVA1zdW+r+VbUlTMPeWD2z3N1X53" +
            "oblBzTHolTWP/vABmpOPPLjdR3O7mrV4x0rd3GzRXPQcmlvSrMwdK2hGs+eaZ+tyoBnNQWhW8T2F" +
            "aEazn5pVeKWw1tmM7vbRLGn/d300t6654ErhWmfTVc0iN7uh2S5cKUQzmr3WrJJ1Oaqfzehuv+Oa" +
            "92/30eyC5qXrcpCbyc0+alZZgz+a0eybZi1t8K+peXS331nN+/Mr3mhuWXPxtN0quVnkZjS3rzlX" +
            "cqyhefT7fgc1z9Izmp3QrMUG/3VysyU3o7llzZlpu/U1j+72O6V5/3YfzU5ptsm0HbmZ3ByAZmVW" +
            "Tlpfs9Xoo35HNO/fvoVm1zQru9f3uprjKby9PprR3IpmLem2W11zNyoNodlNzYXddhvQPPqoH7Dm" +
            "OD2j2T3NynXbbSw3J8U0mtG8Nc3KdtttuNIY7fXRjOZtak5321E3Uzd7r3m2NXJjmrMzHn5r3r99" +
            "C82Oa45q6GZzc1xMoxnNzWvW/MJKk5VGcZ5GM5o3rVnWmsbrZltkGs1obkCzpN4WNEdvD/f6ks5+" +
            "vGZOA80NaVadBv+1NCePwzt9NKO5Ic2q3OC/Gc3Rfw73+mhGcxOasyXHVjRHBwd7fUkvfrym6wjN" +
            "G9SsCg3+m9ecvOTgzi00o3mDmmXVa0tz9O/gTpKqufcEzetqltRrUXPyONjry+rsp+vta+Yu15A0" +
            "S+q1rnn+x+Kd2bzeVjSznkZ4muMM7YLm5Die17M6+98169ChuZbmWQ3tjOb0wcGHc9nra2b95i5o" +
            "Xpy2c0dz+gsdfpi5bP48W5Ms+5zsSdVBzamSw1XN+W87qUlKgyg0d1DzDcvpOqi57CVo7rxmlSyn" +
            "i2Y0e6fZLltOF81o9lGzitflQDOa/dSsfLcdmtHsr2YtrsuBZjT7rFnZvb7RjGa/Naem7dCMZv81" +
            "S/o/Qb6W0y5uI1gAAAAASUVORK5CYII=")!,
        "p4": Data(base64Encoded:
            "iVBORw0KGgoAAAANSUhEUgAAAPAAAADwCAIAAACxN37FAAAMb0lEQVR42u3dbVPUWBrG8XvvSi0P" +
            "O74bEasWeZKxasvRReEzDKNN1X7E/QoKMl9hcRAYR3FGRmiYqq11a9+IOPou+yLd6YQOTfohyTl3" +
            "/l011dB02ssrP8+E052TP/3j3/8Mw1CiW+u+80D0XfpeREIJkz+8fPOwc5d4MEy/dph4Znp78pCn" +
            "zzxKO+SxlEdphzyW8ijtkMdSHqUd8ljKo7RDHkt5lHbIYymP0g55LOVR2iGPpTxKO+SxlEdphzyW" +
            "8ijtkMdSHqUd8ljKo7RDHkt5lHbIYymP0g55LOVR2iGPpTxKO+SxlEdphzyW8ijtkMdSHqUd8ljK" +
            "o7RDHkt5lHbIYymP0g55LOVR2iGPpTxKO+SxlEdphzyW8ijtkMdSHqUd8ljKo7RDHkt5AtohT2ae" +
            "72/dz3jB5OYiIvJDc9+pfgL0kCfaZu3W/eQmeTSLyPezf088Vbaae9X2E6Cn5nnWZu6lf9qH5tQm" +
            "oYjIo7nl6Kut471K+gnQU888a9ERxcWfDqU5+dWj+eVo863jvTL7CdBTtzxr8cFxYZqTmz+aXxaR" +
            "raO9cvoJ0FOfPN/N3O/OU6jm+PZoYTkMZetot+h+AvTUIc/azL1QpCrN8faPFh5Ii3VR/Sh60FyO" +
            "5s4vjgvLxfUToMdwnrWZ+6kNHNAc3T1efCAiz97tjrwfRQ+aS9Yc3x4vLI+8H0UPmivRHP348eKD" +
            "0fYToMdYnrW/3r+4gauao/v24ceLkfSj6EFzhZo7hx+LD0fSj6IHzZVrbpm+/XD4fhQ9aHZBc/Tc" +
            "xu0HQ/aj6EGzI5qj/xq3Hw7Tj6LHTh7/NQ/fj6KHGTrXNDdaB9OD9KPoQbNjY7OEIo2llcH6UfSg" +
            "2TXN0a1xe2WAfhQ9HDc7qHngfhQ9nuZx7TN0RWhuLK3024+iB80uj83tg+m8/Sh6ONIwcKQRb67o" +
            "8S5PhWdSVaBZwsY3K/n7UfQYyGNYc7/9KHr8ylPyOduOaG4sreTsR9HD2Oy4ZgmzHrukH0WPR3mK" +
            "Xh3GZc3rS6t59peih7HZxticnLZDD5otaG6dJIueGq6q6KPmeP6ux/5S9DA2+zE2S65+FD1oNqM5" +
            "nrZDj+t5BluN3J7m9TurvfeXooex2cbYHE/bocejPLXXfEWe7qXA0INmbzW3TpJFD5ptaJbUUmDo" +
            "8fwKazXRvH5ntcf+UvR4kAfNXZtctr8UPX7nQXO6H0UPmv3SLD37UfSg2YxmyThJFj1o9lZz10my" +
            "6EGzz5ol9Wk79KDZC80953wUPWg2o/nCCv7oQbPfmlOzHOhBs++aO7Mc6EGzAc2tWQ70eJUHzb36" +
            "UfS4n+eH5j6a47/g0zfPe+wvRQ9js42xOX0VLPSg2X/N8bQdejzIg+Y8+0vRg2avNEvv/aXo8SLP" +
            "VnMPzSLy5GC79/5S9HiTh7FZrt5fih6P86C5qx9Fjy95to73aq756cH2lftL0cPYbGNsTk7boQfN" +
            "FjSLhIoej/JERx311Pz0YDvP/lL0eJuHsTmjH0WPX3m2jvZqqPnpwb9y9qPoYWy2MTbH03bo8SzP" +
            "1tFurTQ/PdjO34+ix+s8jM0X+lH0+Jhn62i3JpqfvN7uqx9Fj6d5nr3bRXN3P4oe26uj+6tZBupH" +
            "0eNvnmfvdg1rbn1StM9+FD1e54kOPNDctRQYerzNs/nbLprjBxQ9HDf7ftycfEDRYyDPs3cvzGh+" +
            "crA9TD+KHht5nv32As3xtB16LOTZPHxRc82tk2TRYybPZmecrqNmEQnQYyzP5uELEWncfliHOY3u" +
            "fhQ9JvNsHO7UUHM8bYceg3k2D3fqpllEAvQYzrN5uCMSNpZWDHzqKGc/ih7zeTbe7tREs0gYoKcO" +
            "eTYPdyQMG9+sVKu5r3NPBusnQE998my+3RGRxtJK+Zrzn+U6ZD8BeuqWZ+PtjyKyvrRajuac62mM" +
            "qp8APfXME7EWka7jkPLWoSuinwA9Nc+z8euP0YPrd1ZLWL+56H4C9JAnenDj1+fJPOt3VvNo7n1N" +
            "qvL7CdBDnsw8G78897EfRQ95LOVR2iGPpTxKO+SxlEdphzyW8ijtkMdSHqUd8ljKo7RDHkt5lHbI" +
            "YymP0g55LOVR2iGPpTxKO+SxlEdphzyW8ijtkMdSHqUd8ljKo7RDHkt5lHbIYymP0g55LOVR2iGP" +
            "pTyBd+182D/uzpOMGD3z2r159NQwT+B+O2c/HaX/lKs1i8jZT8fJPNfuzaOnDnkCZ9v5sP8uvXkf" +
            "mrvzfHx5HH1/7ds59BjOE7jWztn+kWSs5TOU5mTzH182oweufTuHHnt5AnfSRJQL1ZzMc/ay2R6w" +
            "0WMnT+BCmrO9o6xXL1Bz/DIffz4WkWt359BjIE8oPZYCKyXN2f5RzzUwi9UcP/rxVVNC+eruLHq8" +
            "1tx+67vemuOfnL9qosdrzZK9FFjxac6iGQyXNEdfnL9qishXd+fQ46NmyVgKrMaa49vHn5vo8VFz" +
            "11JgaG4/8/zVCXq80yzpC28Wm+bD3lFGO05qjm7nr09Ewr/8bRY9vmhOLAWG5ow/MAzDiDV6/NAc" +
            "X3gTzdmaO0M1mn3Q3P6lEM2Xa46+i8ZpNDuuWZInyaL5Ms3tN19O0Oy45njarsR2/NTM2OyF5tY7" +
            "hTWfocuv+fz1CZpd1iypFfzRfMXeEhE5PzhFs7OaJbEuB5qv1twep0/R7KbmeNqO4+a8moWx2WHN" +
            "0jrr2/Rn6IrQ/OngFM0OapbEJSnQ3N/Y/OngFM2uae689c2RBkcaBjRHn7azcCZVBZpFPr05RbNT" +
            "miW1FBhjcz+aGZsd1CydpcCGTlPyOduOaP705hTN7mhOftqOsZmx2XvN7V8KnV8dxmXN0XuHaHZB" +
            "c3LajrGZsdl7zZJxkiya0eyt5q6TZB1YVdFDzfLpze9odkGzpD5tN5p2aqeZsdkdzYmTZNGMZv81" +
            "xxfeHLydwVYjN6ZZRP745RTNlWtOzXIwNg+smbHZEc2dWQ40o9mA5tYsB5rRbEOzJC68Ocp20Izm" +
            "SjSLhFrCFdZqorn1aVI0V6dZpGspMMZmxmZ/NcfTdmhGswXNklwKDM1o9l1z4pADzWj2X3P7okFo" +
            "RrMJzclpOzQPrVnQXLFmSZ0ki2Y0e65ZOifJFtgOmtFcXh5FM5rNaBYJFc2j0yxorjxPcN45fSjs" +
            "qSfjRb6c/i9jzw+j+aoD9Yx2ZGDNmSEv1Szd/XQ9Xf8cXL235LK9JZftrXz/uiT//ysyN8vWI3n/" +
            "dckA10KQXqNh5h654l9X4pIUfWtOB0BzvrEHzUVqjqftBtQ8sXgTzfEzx2am0Fyt5mjabvCxWdDM" +
            "2OySZkm+9Y1mNPuuObG2HZrR7L/m5AiN5iE1C5or1ywZS4H1qXly8SaaRWR85jqaK9fctRTYIGNz" +
            "iOaedaO5PM2SvvDmQJpDNKPZFc2JpcCG0Dy5MF1zzeMz19HsgubuFfwZmxmbPdbc/qUQzUNoFjQ7" +
            "o1m6Lrw5oObJhenaah6b+RrNjmiWxIeThhubhbEZzdVrbp0kOxLNk4vTNdQ81p5+RrMLmi9M2w03" +
            "NofC2IzmajVL8q3v4TVPLtyslebE8IxmJzRLZ31oxmbGZv81S+us7xFpDkOZWJiuieb28IxmhzSn" +
            "pu2G1xx9PzF/E81orkRz+q3vUWjuec62lSONkCMNRzVLmPylcHSaJ+ZvGtY8dus6mt3ULMmLBo1w" +
            "bI7eO0QzmkvWLJ2lwEaqObqbnJ9GM5rL1Nz9abuRac7+63HcjOYiNUv603Yj1xxOzN0wo3ns1tdo" +
            "dlxzctpu9JqjF5yYv4FmNJejWTJOkh2p5takR3ucRjOaC9XcdZJsAZpbi4bNT6MZzUVrFpGgBM3R" +
            "/cT8tIh8Pv4PcxpoLkhz4p3CgjXHD3V+TUQzmketObwwy1G05tbhx9wNNKO5CM0iEpSsOXrB8bkp" +
            "EfnSfM+njtA8Qs2SfOu7NM3xT8Znb6AZzSPULKEEVWmO7sfnpiSUzyfvq9XMuSc2NItIUKHmzlH1" +
            "7A0R+dx8X75mznK1pFkkDCrXHN+iCZA/2qxZTwPN/WpujdAuaI6fGY3WEoafT/5bhGbWoTOsOQwj" +
            "0M5oTn41MTsVffnl9P3wmlm/uQ6ak9N2bmlObj5+ayr5zC/xMUlPzVyTqoaaE4ccrmru3jljs1OX" +
            "1537WqVotqi5tRSYR5p71o3mumuW9oU30YxmC5qlvbYdmtFsQbN0TpJFM5r91ywXVvBHM5q91ix9" +
            "LAWGZjQ7r1nS1/pGM5r91pxvKTA0o9kTzSLyfzTM0oFHjetcAAAAAElFTkSuQmCC")!,
    ]

    static let shows: [LocalShow] = [
        LocalShow(id: "s1", title: "Machine Gods", author: "Machine Gods",
                  feedUrl: "https://mock.invalid/s1", artworkUrl: nil,
                  appleCollectionId: nil, lastCheckedAtMs: nil,
                  seenEpisodeIds: []),
        LocalShow(id: "s2", title: "Hard Fork",
                  author: "The New York Times",
                  feedUrl: "https://mock.invalid/s2", artworkUrl: nil,
                  appleCollectionId: nil, lastCheckedAtMs: nil,
                  seenEpisodeIds: []),
        LocalShow(id: "s3", title: "Acquired", author: "Ben & David",
                  feedUrl: "https://mock.invalid/s3", artworkUrl: nil,
                  appleCollectionId: nil, lastCheckedAtMs: nil,
                  seenEpisodeIds: []),
    ]

    static let episodes: [Episode] = [
        Episode(id: "ep-s1-1", showId: "s1",
                title: "The Agents Are Coming for the Roadmap",
                audioUrl: "https://mock.invalid/ep1.mp3",
                publishedAt: "2026-12-24T00:00:00Z", durationSec: 3720,
                artworkUrl: nil, episodeDescription: nil),
        Episode(id: "ep-s1-2", showId: "s1",
                title: "Compute, Capital, and the Next Moat",
                audioUrl: "https://mock.invalid/ep2.mp3",
                publishedAt: "2026-12-17T00:00:00Z", durationSec: 3180,
                artworkUrl: nil, episodeDescription: nil),
        Episode(id: "ep-s1-3", showId: "s1",
                title: "What the Models Did on Christmas",
                audioUrl: "https://mock.invalid/ep3.mp3",
                publishedAt: "2026-12-10T00:00:00Z", durationSec: 2940,
                artworkUrl: nil, episodeDescription: nil),
    ]

    /// Recent Episodes heads across all three mock shows
    /// (Dec 25, 2026 screenshot matrix): interleaved dates so
    /// cross-show reverse-chron order is visible.
    static let recentByShow: [String: [Episode]] = [
        "s1": [episodes[0], episodes[1]],
        "s2": [
            Episode(id: "ep-s2-1", showId: "s2",
                    title: "AI Agents Get a Corner Office",
                    audioUrl: "https://mock.invalid/s2e1.mp3",
                    publishedAt: "2026-12-23T00:00:00Z",
                    durationSec: 2700, artworkUrl: nil,
                    episodeDescription: nil),
            Episode(id: "ep-s2-2", showId: "s2",
                    title: "The Year in Tech, Argued Loudly",
                    audioUrl: "https://mock.invalid/s2e2.mp3",
                    publishedAt: "2026-12-19T00:00:00Z",
                    durationSec: 3000, artworkUrl: nil,
                    episodeDescription: nil),
        ],
        "s3": [
            Episode(id: "ep-s3-1", showId: "s3",
                    title: "Costco: The Membership Machine",
                    audioUrl: "https://mock.invalid/s3e1.mp3",
                    publishedAt: "2026-12-21T00:00:00Z",
                    durationSec: 5400, artworkUrl: nil,
                    episodeDescription: nil),
        ],
    ]

    /// Cover art (generated PNGs, DEBUG only) so simulator
    /// screenshots prove the real artwork rendering path
    /// (Entry.artworkData -> ArtworkView / MPNowPlaying) instead of
    /// the placeholder. watchOS has no UIGraphicsImageRenderer,
    /// hence embedded data; excluded from Release with the seed.
    static let musicArtworkData = Data(base64Encoded:
        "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")
    static let podcastArtworkData = Data(base64Encoded:
        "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")

    static var podcastState: LocalPodcastState {
        var state = LocalPodcastState()
        state.shows = shows
        state.lastPlayedShowId = "s1"
        state.lastPlayedEpisode = LocalEpisodeSnapshot(
            id: episodes[0].id, title: episodes[0].title,
            audioUrl: episodes[0].audioUrl,
            publishedAt: episodes[0].publishedAt,
            durationSec: episodes[0].durationSec, artworkUrl: nil,
            transcriptUrl: nil, transcriptType: nil)
        state.progress = [episodes[0].id: 1245, episodes[1].id: 640]
        state.playedIds = [episodes[2].id]
        state.speed = 1.25
        return state
    }
}
#endif
