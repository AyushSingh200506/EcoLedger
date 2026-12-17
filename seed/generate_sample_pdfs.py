"""Generate realistic sample manufacturing PDF invoices for EcoLedger demo."""

import os
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas


OUT_DIR = os.path.join(os.path.dirname(__file__), "sample_invoices")
os.makedirs(OUT_DIR, exist_ok=True)


def make_pdf(filename: str, title: str, lines: list):
    path = os.path.join(OUT_DIR, filename)
    c = canvas.Canvas(path, pagesize=A4)
    width, height = A4
    y = height - 60

    c.setFont("Helvetica-Bold", 16)
    c.drawString(50, y, title)
    y -= 30

    c.setFont("Helvetica", 11)
    for line in lines:
        c.drawString(50, y, line)
        y -= 20

    c.save()
    print(f"Generated {path}")


if __name__ == "__main__":
    make_pdf(
        "electricity_bill_nov2026.pdf",
        "HPSEB INDUSTRIAL ELECTRICITY BILL",
        [
            "Utility: Himachal Pradesh State Electricity Board Ltd.",
            "Bill Number: HPSEB-IND-2026-8841",
            "Bill Date: 2026-11-30",
            "Billing Period: November 2026",
            "Consumer: ABC Manufacturing Pvt. Ltd., Industrial Area, Hamirpur",
            "Meter Reading Previous: 142,100 kWh",
            "Meter Reading Current: 147,300 kWh",
            "Units Consumed: 5200 kWh",
            "Energy Charges & Fixed Demand: Rs. 43,680",
            "Total Amount Payable: Rs. 43,680",
        ],
    )
    make_pdf(
        "diesel_invoice_nov2026.pdf",
        "HPCL INDUSTRIAL FUEL TAX INVOICE",
        [
            "Supplier: HPCL Commercial Fuel Depot, Una Highway",
            "Invoice Number: INV-1024",
            "Invoice Date: 15 November 2026",
            "Buyer: ABC Manufacturing Pvt. Ltd.",
            "Product: High Speed Diesel (HSD) for DG Set",
            "Quantity: 200 Litres",
            "Rate: Rs. 90.00 / Litre",
            "Total Amount: Rs. 18,000",
        ],
    )
    make_pdf(
        "steel_invoice_nov2026.pdf",
        "RAW MATERIAL TAX INVOICE",
        [
            "Supplier: XYZ Steel Traders Pvt. Ltd.",
            "Invoice Number: STL-2026-449",
            "Invoice Date: 2026-11-18",
            "Buyer: ABC Manufacturing Pvt. Ltd.",
            "Item Description: Cold Rolled Carbon Steel Sheets",
            "Net Weight Quantity: 1500 kg",
            "Rate: Rs. 68.00 / kg",
            "Total Amount: Rs. 1,02,000",
        ],
    )
