from pathlib import Path
import fitz
from reportlab.lib.colors import HexColor, black
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.enums import TA_CENTER
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas
from reportlab.platypus import Paragraph

BASE = Path(r"C:\Users\melha_eay78bj\Desktop\code")
SOURCE = Path(r"C:\Users\melha_eay78bj\Desktop\my docs\amine_el_hanine_CV.pdf")
TEMP = BASE / "tmp" / "pdfs"
OUT = BASE / "output" / "pdf" / "amine_el_hanine_CV_administrateur_2eme_grade.pdf"
PHOTO = TEMP / "amine_photo.png"

for name, filename in {
    "Arial": "arial.ttf", "Arial-Bold": "arialbd.ttf", "Arial-Italic": "ariali.ttf",
}.items():
    pdfmetrics.registerFont(TTFont(name, str(Path(r"C:\Windows\Fonts") / filename)))


def extract_photo():
    TEMP.mkdir(parents=True, exist_ok=True)
    doc = fitz.open(SOURCE)
    # Portrait bounds in the original A4 source, preserved as a clean crop.
    pix = doc[0].get_pixmap(clip=fitz.Rect(33, 33, 99, 123), matrix=fitz.Matrix(3, 3), alpha=False)
    pix.save(PHOTO)
    doc.close()


def paragraph(c, html, x, y, width, style):
    p = Paragraph(html, style)
    _, h = p.wrap(width, 1000)
    p.drawOn(c, x, y - h)
    return y - h


def section(c, title, y):
    c.setFont("Arial-Bold", 15)
    c.setFillColor(black)
    c.drawString(36, y, title)
    return y - 12


def bullet(c, y, title, body, style, indent=54):
    c.setFont("Arial", 10.2)
    c.drawString(36, y - 8, "—")
    return paragraph(c, f"<b>{title}</b> {body}", indent, y, 505, style) - 6


def build():
    extract_photo()
    OUT.parent.mkdir(parents=True, exist_ok=True)
    c = canvas.Canvas(str(OUT), pagesize=A4)
    width, height = A4
    c.setTitle("CV - Administrateur 2eme grade informatique")
    c.setAuthor("EL HANINE AMINE")

    body = ParagraphStyle("body", fontName="Arial", fontSize=10.1, leading=12.2, textColor=black)
    small = ParagraphStyle("small", parent=body, fontSize=9.6, leading=11.3)
    role = ParagraphStyle("role", fontName="Arial", fontSize=10.3, leading=12, alignment=TA_CENTER)

    # Header
    c.drawImage(ImageReader(str(PHOTO)), 36, height - 132, width=64, height=88, mask="auto")
    c.setStrokeColor(HexColor("#69be8c"))
    c.setLineWidth(.8)
    c.line(100, height - 132, 100, height - 44)
    c.setFont("Arial-Bold", 18)
    c.drawCentredString(332, height - 57, "Administrateur 2ᵉ grade - Informatique")
    c.setFont("Arial-Bold", 17)
    c.drawCentredString(332, height - 78, "EL HANINE AMINE")
    c.setFont("Arial", 9.5)
    c.drawCentredString(390, height - 96, "Settat, Maroc  •  +212 6 08 28 89 81  •  melhanineamine@gmail.com")
    c.drawCentredString(390, height - 111, "LinkedIn  •  GitHub")
    c.setStrokeColor(HexColor("#666666"))
    c.setLineWidth(.6)
    c.line(36, height - 133, width - 36, height - 133)

    y = height - 163
    y = section(c, "Profil", y)
    y = paragraph(c,
        "Titulaire d’un Master en Systèmes Intelligents pour l’Éducation (ENS Meknès, 2026), "
        "je possède une expérience en conception, déploiement et maintenance d’applications et de systèmes "
        "d’information. Mes compétences en développement backend, bases de données, Linux, automatisation et "
        "gestion documentaire peuvent contribuer à la modernisation des services numériques de la Faculté de Médecine et de Pharmacie de Settat.",
        36, y, 523, body) - 20

    y = section(c, "Compétences adaptées au poste", y)
    y = bullet(c, y, "Systèmes et déploiement :", "Linux, déploiement de GLPI, scripts d’automatisation et outils de gestion des tâches répétitives.", body)
    y = bullet(c, y, "Développement et données :", "Python, SQL, PHP, JavaScript; APIs REST, FastAPI, Django, Laravel, PostgreSQL et Qdrant.", body)
    y = bullet(c, y, "Applications métier :", "conception d’outils de gestion, centralisation des opérations, gestion documentaire et production de livrables Office/PDF.", body) - 10

    y = section(c, "Réalisations pertinentes", y)
    y = bullet(c, y, "Nexus - espace de travail local-first :", "application de bureau intégrant la production de documents Word, Excel, PowerPoint et PDF, la recherche dans les documents et des fonctionnalités d’assistance.", small)
    y = bullet(c, y, "TeacherLM - plateforme documentaire :", "application full-stack pour organiser et interroger des documents, avec recherche hybride, base de données vectorielle et architecture modulaire en microservices.", small)
    y = bullet(c, y, "Application de gestion de restaurant :", "développement d’une application web visant à centraliser les opérations et à automatiser des processus métier.", small) - 10

    y = section(c, "Expérience professionnelle", y)
    y = bullet(c, y, "Développeur Full-Stack / Backend Freelance - LiadTech (Paris, France)", "<i>À distance | 2024 (4 mois)</i><br/>Backend d’une application de gestion d’entreprise : architecture de base de données, API RESTful et logique métier pour les stocks, les employés et les ressources internes.", small)
    y = bullet(c, y, "Stagiaire en Développement Web - Up Network Maroc", "<i>Sur site | 2024 (6 mois)</i><br/>Développement d’une application web de gestion de restaurant et automatisation des opérations.", small)
    y = bullet(c, y, "Stagiaire en Développement Web - LPN", "<i>Sur site | 2023 (1 mois)</i><br/>Déploiement de GLPI sur des serveurs Linux; scripts d’automatisation et de web scraping pour réduire les tâches répétitives.", small) - 10

    y = section(c, "Formation", y)
    for line in [
        "2024-2026 : Master en Systèmes Intelligents pour l’Éducation, École Normale Supérieure (ENS), Meknès.",
        "2023-2024 : Licence Professionnelle en Développement Logiciel et Web, ENS, Tétouan.",
        "2021-2023 : BTS en Développement des Systèmes d’Information, Lycée Technique, Settat.",
    ]:
        y = bullet(c, y, "", line, small, indent=54)

    y -= 4
    y = section(c, "Langues", y)
    c.setFont("Arial", 10.2)
    c.drawString(36, y - 9, "Arabe (langue maternelle)     Anglais (niveau professionnel)     Français (intermédiaire)")
    c.save()
    print(OUT)


if __name__ == "__main__":
    build()
