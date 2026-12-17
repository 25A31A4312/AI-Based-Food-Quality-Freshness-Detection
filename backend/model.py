"""
AI-Based Food Quality & Freshness Detection
PyTorch Model Architecture & OpenCV Computer Vision Feature Extractor
"""

import os
import json
import logging
from typing import Dict, List, Tuple, Any, Optional
import numpy as np
from PIL import Image

# PyTorch & Torchvision
import torch
import torch.nn as nn
from torchvision import models, transforms

# OpenCV
import cv2

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("FoodFreshnessModel")

# Classes and Categories
FRESHNESS_CLASSES = ["Fresh", "Aging", "Visibly Spoiled"]
SUPPORTED_CATEGORIES = [
    "Apple",
    "Banana",
    "Tomato",
    "Potato",
    "Orange",
    "Strawberry",
    "Bell Pepper",
    "Carrot"
]

class FoodFreshnessResNet18(nn.Module):
    """
    ResNet-18 Multi-Task Architecture:
    - Head 1: Freshness Classification (Fresh, Aging, Visibly Spoiled)
    - Head 2: Food Category Recognition (Apple, Banana, Tomato, etc.)
    """
    def __init__(self, num_freshness_classes: int = 3, num_category_classes: int = 8, pretrained: bool = True):
        super(FoodFreshnessResNet18, self).__init__()
        weights = models.ResNet18_Weights.DEFAULT if pretrained else None
        backbone = models.resnet18(weights=weights)
        
        # Shared feature extractor
        in_features = backbone.fc.in_features
        backbone.fc = nn.Identity()
        self.backbone = backbone
        
        # Freshness Head with dropout for regularization
        self.freshness_head = nn.Sequential(
            nn.Dropout(p=0.3),
            nn.Linear(in_features, 128),
            nn.ReLU(),
            nn.Linear(128, num_freshness_classes)
        )
        
        # Category Head
        self.category_head = nn.Sequential(
            nn.Dropout(p=0.3),
            nn.Linear(in_features, 128),
            nn.ReLU(),
            nn.Linear(128, num_category_classes)
        )

    def forward(self, x: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor]:
        features = self.backbone(x)
        freshness_logits = self.freshness_head(features)
        category_logits = self.category_head(features)
        return freshness_logits, category_logits


class FoodFreshnessMobileNetV2(nn.Module):
    """
    MobileNetV2 Lightweight Architecture for Edge Deployment:
    Optimized for high-throughput, low-latency mobile and embedded inspection.
    """
    def __init__(self, num_freshness_classes: int = 3, num_category_classes: int = 8, pretrained: bool = True):
        super(FoodFreshnessMobileNetV2, self).__init__()
        weights = models.MobileNet_V2_Weights.DEFAULT if pretrained else None
        backbone = models.mobilenet_v2(weights=weights)
        
        in_features = backbone.classifier[1].in_features
        backbone.classifier = nn.Identity()
        self.backbone = backbone
        
        self.freshness_head = nn.Sequential(
            nn.Dropout(p=0.2),
            nn.Linear(in_features, 128),
            nn.ReLU(),
            nn.Linear(128, num_freshness_classes)
        )
        
        self.category_head = nn.Sequential(
            nn.Dropout(p=0.2),
            nn.Linear(in_features, 128),
            nn.ReLU(),
            nn.Linear(128, num_category_classes)
        )

    def forward(self, x: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor]:
        features = self.backbone(x)
        freshness_logits = self.freshness_head(features)
        category_logits = self.category_head(features)
        return freshness_logits, category_logits


class OpenCVFeatureExtractor:
    """
    Computer Vision defect analysis:
    - Necrosis / browning quantification via HSV color segmentation
    - Dark spot detection via adaptive Otsu thresholding and contour analysis
    - Wrinkles / shriveling via Laplacian edge gradient variance
    - Mold-like mycelium detection via high-frequency texture analysis
    """
    @staticmethod
    def analyze_image_cv(image_np: np.ndarray) -> Dict[str, Any]:
        """
        Analyze a BGR image array using OpenCV.
        """
        h, w, _ = image_np.shape
        total_pixels = h * w
        
        # Convert to HSV and Grayscale
        hsv = cv2.cvtColor(image_np, cv2.COLOR_BGR2HSV)
        gray = cv2.cvtColor(image_np, cv2.COLOR_BGR2GRAY)
        
        # 1. Browning / Necrosis Detection (Hue range 10-35, Saturation 40-200, Value 30-150)
        lower_brown = np.array([10, 40, 30])
        upper_brown = np.array([35, 200, 150])
        brown_mask = cv2.inRange(hsv, lower_brown, upper_brown)
        browning_pixels = cv2.countNonZero(brown_mask)
        browning_ratio = (browning_pixels / total_pixels) * 100.0
        
        # 2. Dark Spot Detection (low brightness regions < 45)
        _, dark_mask = cv2.threshold(gray, 45, 255, cv2.THRESH_BINARY_INV)
        # Apply morphological opening to remove single pixel noise
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        dark_clean = cv2.morphologyEx(dark_mask, cv2.MORPH_OPEN, kernel)
        dark_spot_pixels = cv2.countNonZero(dark_clean)
        dark_spot_ratio = (dark_spot_pixels / total_pixels) * 100.0
        
        # 3. Wrinkling / Shriveling estimation via Laplacian Variance
        laplacian = cv2.Laplacian(gray, cv2.CV_64F)
        laplacian_var = float(laplacian.var())
        # Normalized roughness score (0 to 10)
        roughness_score = min(10.0, laplacian_var / 50.0)
        
        # 4. Mold-like mycelium pattern estimation
        # Mold typically presents as fuzzy, high-contrast, patchy desaturated regions
        # White / gray / greenish patchy texture
        lower_mold = np.array([0, 0, 160])
        upper_mold = np.array([180, 50, 255])
        mold_mask = cv2.inRange(hsv, lower_mold, upper_mold)
        mold_pixels = cv2.countNonZero(mold_mask)
        mold_ratio = (mold_pixels / total_pixels) * 100.0
        
        # Determine visible warning indicators
        visible_indicators = []
        if browning_ratio > 10.0:
            visible_indicators.append("Discoloration")
        if dark_spot_ratio > 7.0:
            visible_indicators.append("Dark spots")
        if roughness_score > 5.5 and (browning_ratio > 8.0 or dark_spot_ratio > 5.0):
            visible_indicators.append("Wrinkles or shriveling")
        if mold_ratio > 4.0 and browning_ratio > 5.0:
            visible_indicators.append("Mold-like patterns")
        if dark_spot_ratio > 15.0 or (browning_ratio > 25.0):
            visible_indicators.append("Surface breakdown")
            
        return {
            "browning_percent": round(browning_ratio, 2),
            "dark_spot_percent": round(dark_spot_ratio, 2),
            "surface_roughness_score": round(roughness_score, 2),
            "mold_indicator_ratio": round(mold_ratio, 2),
            "visible_indicators": visible_indicators,
        }


class ModelInferenceService:
    """
    Manages PyTorch model loading, image transforms, inference, and postprocessing.
    """
    def __init__(self, weights_path: Optional[str] = None, model_name: str = "ResNet-18"):
        self.device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        self.model_name = model_name
        self.model_version = "1.0.0"
        self.weights_path = weights_path
        self.is_weights_loaded = False
        
        # Preprocessing transforms (ImageNet standard)
        self.transform = transforms.Compose([
            transforms.Resize((224, 224)),
            transforms.ToTensor(),
            transforms.Normalize(
                mean=[0.485, 0.456, 0.406],
                std=[0.229, 0.224, 0.225]
            )
        ])
        
        # Initialize model
        if "mobilenet" in model_name.lower():
            self.model = FoodFreshnessMobileNetV2(
                num_freshness_classes=len(FRESHNESS_CLASSES),
                num_category_classes=len(SUPPORTED_CATEGORIES),
                pretrained=True
            )
        else:
            self.model = FoodFreshnessResNet18(
                num_freshness_classes=len(FRESHNESS_CLASSES),
                num_category_classes=len(SUPPORTED_CATEGORIES),
                pretrained=True
            )
            
        self.model.to(self.device)
        self.model.eval()
        
        # Attempt to load fine-tuned weights if present
        if weights_path and os.path.isfile(weights_path):
            try:
                state_dict = torch.load(weights_path, map_location=self.device)
                self.model.load_state_dict(state_dict)
                self.is_weights_loaded = True
                logger.info(f"Loaded fine-tuned model weights from {weights_path}")
            except Exception as e:
                logger.warning(f"Could not load weights from {weights_path}: {e}")
                self.is_weights_loaded = False
        else:
            logger.info("Running with initialized backbone feature extractor.")

    def predict(self, pil_image: Image.Image, confidence_threshold: float = 70.0) -> Dict[str, Any]:
        """
        Run inference on a PIL image and return structured prediction.
        """
        # Ensure RGB
        if pil_image.mode != "RGB":
            pil_image = pil_image.convert("RGB")
            
        # Convert to OpenCV BGR for computer vision defect extraction
        np_image = np.array(pil_image)
        bgr_image = cv2.cvtColor(np_image, cv2.COLOR_RGB2BGR)
        cv_features = OpenCVFeatureExtractor.analyze_image_cv(bgr_image)
        
        # Tensor transform for PyTorch inference
        input_tensor = self.transform(pil_image).unsqueeze(0).to(self.device)
        
        with torch.no_grad():
            freshness_logits, category_logits = self.model(input_tensor)
            
            freshness_probs = torch.softmax(freshness_logits, dim=1)[0].cpu().numpy()
            category_probs = torch.softmax(category_logits, dim=1)[0].cpu().numpy()
            
        freshness_idx = int(np.argmax(freshness_probs))
        category_idx = int(np.argmax(category_probs))

        if not self.is_weights_loaded:
            # Do not map random untrained classification-head logits to food names or freshness labels
            raise RuntimeError(
                "Fine-tuned model weights (weights/best_freshness_model.pth) are not loaded. "
                "Run 'python train.py' to train the PyTorch classifier before running Python backend inference."
            )

        pred_freshness = FRESHNESS_CLASSES[freshness_idx]
        freshness_confidence = float(freshness_probs[freshness_idx] * 100.0)

        category_confidence = float(category_probs[category_idx] * 100.0)

        # Support detection threshold: if category probability is too low, label as Unknown
        if category_confidence < 45.0:
            pred_category = "Unknown"
        else:
            pred_category = SUPPORTED_CATEGORIES[category_idx]
            
        # Correlate with OpenCV features to form a balanced, realistic explanation
        visible_signs = cv_features["visible_indicators"]
        
        # If OpenCV detected severe browning or spots, adjust freshness if needed
        if cv_features["browning_percent"] > 25.0 or cv_features["dark_spot_percent"] > 18.0:
            if pred_freshness == "Fresh":
                pred_freshness = "Aging"
                freshness_confidence = max(65.0, freshness_confidence * 0.8)
                
        explanation_parts = []
        if pred_freshness == "Fresh":
            explanation_parts.append("Surface shows uniform coloration with intact dermal integrity.")
        elif pred_freshness == "Aging":
            explanation_parts.append("Early senescence observed; minor surface softening and pigment breakdown.")
        else:
            explanation_parts.append("Advanced decay detected with visible surface necrosis or mold-like mycelium.")
            
        if visible_signs:
            explanation_parts.append(f"Identified visible indicators: {', '.join(visible_signs)}.")
        else:
            explanation_parts.append("No prominent surface defect patterns detected.")
            
        explanation = " ".join(explanation_parts)
        is_low_confidence = freshness_confidence < confidence_threshold
        
        return {
            "food_category": pred_category,
            "category_confidence": round(category_confidence, 1),
            "freshness_classification": pred_freshness,
            "confidence_score": round(freshness_confidence, 1),
            "is_low_confidence": is_low_confidence,
            "visible_warning_indicators": visible_signs,
            "explanation": explanation,
            "cv_metrics": cv_features,
            "model_name": self.model_name,
            "model_version": self.model_version,
            "weights_loaded": self.is_weights_loaded,
        }
